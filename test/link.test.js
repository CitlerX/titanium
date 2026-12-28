import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { createServer, request } from 'node:http';
import http2 from 'node:http2';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test as nodeTest } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

// Black-box tests of the shared link: the hub and the computers are real processes that share nothing but the network.
const test = (name, fn) => nodeTest(name, { timeout: 20_000 }, fn);
const PASSWORD = 'correct horse';
const MODEL = 'ollama/tiny:1b';
const running = new Set();
const folders = [];
const servers = [];

async function until(check, what, ms = 10_000) {
  for (const end = Date.now() + ms; ;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) assert.fail(`Waited too long until ${what}.`);
    await sleep(25);
  }
}

class Titanium {
  log = '';
  port = 0;
  data = mkdtempSync(join(tmpdir(), 'titanium-link-'));
  constructor() {
    folders.push(this.data);
    // Never the real Ollama on this computer: the unload route empties it.
    const db = new DatabaseSync(join(this.data, 'titanium.db'));
    db.exec(`CREATE TABLE settings (key TEXT PRIMARY KEY, value INTEGER NOT NULL); INSERT INTO settings VALUES ('ollamaUrl', 'http://127.0.0.1:9')`);
    db.close();
  }
  async start() {
    const proc = this.proc = spawn(process.execPath, [join(import.meta.dirname, '..', 'server.js')], {
      // Tailscale and the internet are out of reach, in case a route that must be refused is not.
      env: { ...process.env, PORT: String(this.port), TITANIUM_DATA: this.data, TAILSCALE: join(this.data, 'none'),
        NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: 'http://127.0.0.1:9', NO_PROXY: 'localhost,127.0.0.1', NODE_TEST_CONTEXT: '' },
      stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    });
    running.add(proc);
    proc.on('exit', () => running.delete(proc));
    let printed = '';
    proc.stdout.on('data', (d) => { printed += d; this.log += d; });
    proc.stderr.on('data', (d) => { this.log += d; });
    await until(() => {
      assert.equal(proc.exitCode, null, `The server stopped: ${this.log}`);
      this.port = Number(/localhost:(\d+)/.exec(printed)?.[1] ?? this.port);
      return /localhost:\d+/.test(printed);
    }, 'the server is running');
    this.base = `http://localhost:${this.port}`;
    return this;
  }
  async stop() {
    if (!running.has(this.proc)) return;
    const gone = once(this.proc, 'exit');
    this.proc.kill();
    await gone;
  }
  call(cookie, method, path, body, { headers, signal = AbortSignal.timeout(10_000) } = {}) {
    return fetch(this.base + path, {
      method, signal, redirect: 'manual', headers: { cookie: cookie ?? '', ...headers },
      body: body && (Buffer.isBuffer(body) ? body : JSON.stringify(body)),
    });
  }
  async json(...args) {
    const res = await this.call(...args);
    const text = await res.text();
    assert.equal(res.status, 200, `${args[1]} ${args[2]}: ${text}`);
    return JSON.parse(text);
  }
  async status(...args) {
    const res = await this.call(...args);
    await res.text();
    return res.status;
  }
  async enter(route, name) {
    const res = await this.call(null, 'POST', `/api/${route}`, { name, email: `${name}@example.test`, password: PASSWORD });
    assert.equal(res.status, 200, await res.text());
    return res.headers.get('set-cookie').split(';')[0];
  }
  // Does the text stand anywhere in the files this Titanium keeps?
  stored(text) {
    return readdirSync(this.data, { recursive: true }).map((f) => join(this.data, f))
      .some((f) => statSync(f).isFile() && readFileSync(f).includes(text));
  }
}

// fetch tidies paths up; this sends them as they are.
async function raw(on, cookie, method, path) {
  const req = request({ host: '127.0.0.1', port: on.port, method, path, agent: false, headers: { host: `localhost:${on.port}`, cookie } });
  req.end(method === 'POST' ? '{}' : undefined);
  const [res] = await once(req, 'response', { signal: AbortSignal.timeout(10_000) });
  let text = '';
  for await (const chunk of res) text += chunk;
  return { status: res.statusCode, text };
}

async function listen(server) {
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

const hub = new Titanium();
const kitchen = new Titanium();
const attic = new Titanium();
const asked = []; // what the model was asked, and handles to steer its answer
let ollamaUrl;
let ada, bob, cyd; // on the hub: the admin, and two people without "here"
let kim, lee; // the admins of the two computers
let kitchenId, atticId;

const computers = async (who) => (await hub.json(who, 'GET', '/api/computers')).computers;
const newCode = async (who, on = hub) => (await on.json(who, 'POST', '/api/computers/code', {})).code;
const link = (body, on = hub) => on.call(null, 'POST', '/api/link', body);
const online = (id, want = true) => until(async () => (await computers(bob)).find((c) => c.id === id)?.online === want, `computer ${id} is ${want ? 'online' : 'offline'}`);
const hubState = (computer, cookie, want) => until(async () => (await computer.json(cookie, 'GET', '/api/hub')).state === want, `the link is ${want}`);

async function pair(computer, cookie, who) {
  const old = (await computers(who)).map((c) => c.id);
  const res = await computer.call(cookie, 'POST', '/api/hub', { address: hub.base, code: await newCode(who) });
  assert.equal(res.status, 200, await res.text());
  return until(async () => (await computers(who)).find((c) => c.online && !old.includes(c.id))?.id, 'the new computer is online');
}

// Opens the link like a computer does. Returns the status if the hub refuses it, or 0 if it only hangs up.
async function dial(token, { path = '/api/link', upgrade = 'titanium', host, answer = (stream) => { stream.respond({ ':status': 200 }); stream.end(); } } = {}) {
  const req = request({
    host: '127.0.0.1', port: hub.port, path, agent: false,
    headers: { host: host ?? `localhost:${hub.port}`, connection: 'Upgrade', upgrade, ...(token && { authorization: `Bearer ${token}` }) },
  }).end();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { req.destroy(); reject(new Error('The hub did not answer the upgrade.')); }, 5000);
    const done = (value) => { clearTimeout(timer); resolve(value); };
    req.on('error', () => done(0));
    req.on('response', (res) => { res.resume(); done(res.statusCode); });
    req.on('upgrade', (res, socket, head) => {
      const server = http2.createServer();
      server.on('stream', (stream, headers) => { stream.on('error', () => {}); answer(stream, headers); });
      server.on('sessionError', () => {});
      socket.on('error', () => {});
      if (head.length) socket.unshift(head);
      server.emit('connection', socket);
      done({ socket, closed: new Promise((gone) => { socket.on('close', () => gone(true)); }) });
    });
  });
}

async function fakeComputer(who, name, answer) {
  const { token, id } = await (await link({ code: await newCode(who), name })).json();
  return { token, id, ...await dial(token, { answer }) };
}

before(async () => {
  const ollama = createServer(async (req, res) => {
    if (req.url === '/api/tags') return res.end(JSON.stringify({ models: [{ name: 'tiny:1b', size: 5 }] }));
    if (req.url === '/api/show') return res.end('{}');
    if (req.url === '/api/ps') return res.end('{"models":[]}');
    let body = '';
    for await (const chunk of req) body += chunk;
    const piece = (content, more) => `${JSON.stringify({ message: { content }, ...more })}\n`;
    const ask = {
      body: JSON.parse(body), closed: false,
      finish: () => res.end(piece('second', { done: true, eval_count: 2 })),
    };
    res.on('close', () => { ask.closed = true; });
    asked.push(ask);
    res.write(piece('first '));
  });
  ollamaUrl = `http://127.0.0.1:${await listen(ollama)}`;
  await Promise.all([hub, kitchen, attic].map((t) => t.start()));
  ada = await hub.enter('signup', 'ada');
  for (const name of ['bob', 'cyd']) {
    await hub.json(ada, 'POST', '/api/users', { name, email: `${name}@example.test`, password: PASSWORD });
  }
  [bob, cyd, kim, lee] = await Promise.all([hub.enter('signin', 'bob'), hub.enter('signin', 'cyd'), kitchen.enter('signup', 'kim'), attic.enter('signup', 'lee')]);
  await kitchen.json(kim, 'POST', '/api/settings', { ollamaUrl });
  await kitchen.json(kim, 'POST', '/api/ollama', {});
}, { timeout: 20_000 });

process.on('exit', () => { for (const proc of running) proc.kill(); });
after(async () => {
  await Promise.all([...running].map((proc) => { const gone = once(proc, 'exit'); proc.kill(); return gone; }));
  for (const server of servers) { server.close(); server.closeAllConnections(); }
  for (const folder of folders) rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test('only the admin connects a computer, and only to an https address or this machine', async () => {
  await kitchen.json(kim, 'POST', '/api/users', { name: 'guest', email: 'guest@example.test', password: PASSWORD, here: true });
  const guest = await kitchen.enter('signin', 'guest');
  assert.equal(await kitchen.status(guest, 'GET', '/api/hub'), 403);
  assert.equal(await kitchen.status(guest, 'POST', '/api/hub', { address: hub.base, code: 'ABCD-EFGH' }), 403);
  assert.equal(await kitchen.status(guest, 'DELETE', '/api/hub'), 403);
  for (const address of ['http://example.test', 'http://localhost.example.test', 'http://127.0.0.1.example.test', 'http://localhost@example.test', 'http://192.168.1.5:3000', 'ftp://localhost', 'file:///etc', 'junk', '', null, 5]) {
    assert.equal(await kitchen.status(kim, 'POST', '/api/hub', { address, code: 'ABCD-EFGH' }), 400, String(address));
  }
  assert.equal((await kitchen.json(kim, 'GET', '/api/hub')).state, 'off');
});

test('a computer is connected with a code, which works once', async () => {
  assert.deepEqual(await computers(bob), []);
  const { code, minutes } = await hub.json(bob, 'POST', '/api/computers/code', {});
  assert.match(code, /^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
  assert.equal(minutes, 10);
  assert.ok((await kitchen.call(kim, 'POST', '/api/hub', { address: hub.base, code: 'ZZZZ-ZZZZ' })).status >= 400);
  assert.equal(await kitchen.status(kim, 'POST', '/api/hub', { address: hub.base, code: ` ${code.toLowerCase().replace('-', ' ')} ` }), 200);
  await hubState(kitchen, kim, 'on');
  const [mine, ...rest] = await until(async () => { const list = await computers(bob); return list[0]?.online && list; }, 'the computer is online');
  assert.equal(rest.length, 0);
  assert.deepEqual(Object.keys(mine).sort(), ['id', 'name', 'online']);
  assert.ok(mine.name);
  kitchenId = mine.id;
  assert.equal((await link({ code, name: 'Again' })).status, 400);
  assert.equal((await kitchen.json(kim, 'GET', '/api/hub')).address, hub.base);
});

test('codes: dashes and case are ignored, names are checked, a new code replaces the old one', async () => {
  const old = await newCode(cyd);
  const code = await newCode(cyd);
  assert.equal((await link({ code: old, name: 'Old' })).status, 400);
  for (const body of [{ code: null, name: 'x' }, { name: 'x' }, { code: ['a'], name: 'x' }]) assert.equal((await link(body)).status, 400, JSON.stringify(body));
  const res = await link({ code: `${code.toLowerCase().replaceAll('-', '').split('').join('-')}  `, name: '  Shed  ' });
  assert.equal(res.status, 200);
  const { token, id } = await res.json();
  assert.deepEqual(await computers(cyd), [{ id, name: 'Shed', online: false }]);
  assert.ok(!hub.stored(token), 'the token is stored as it is');
  for (const name of ['', '   ', 'x'.repeat(81), 5]) assert.equal((await link({ code: await newCode(cyd), name })).status, 400, `name ${JSON.stringify(name)}`);
  assert.equal((await computers(cyd)).length, 1);
  assert.equal(await hub.status(cyd, 'DELETE', `/api/computers?id=${id}`), 200);
  assert.deepEqual(await computers(cyd), []);
});

test('people reach their own computer and nobody else does, not even the admin of the hub', async () => {
  const state = await hub.json(bob, 'GET', `/pc/${kitchenId}/api/state`);
  assert.equal(state.remote, true);
  assert.deepEqual([state.user.name, state.user.role], ['kim', 'admin']);
  assert.ok(state.models.some((m) => m.id === MODEL));
  assert.ok(!(await kitchen.json(kim, 'GET', '/api/state')).remote);
  for (const who of [ada, cyd]) {
    assert.deepEqual(await computers(who), []);
    const theirs = await hub.call(who, 'GET', `/pc/${kitchenId}/api/state`);
    const unknown = await hub.call(who, 'GET', '/pc/99999/api/state');
    assert.deepEqual([theirs.status, unknown.status], [404, 404]);
    assert.equal(await theirs.text(), await unknown.text()); // nobody learns which computers exist
    assert.equal(await hub.status(who, 'POST', `/pc/${kitchenId}/api/chat`, { model: MODEL, content: 'x' }), 404);
    assert.equal(await hub.status(who, 'DELETE', `/api/computers?id=${kitchenId}`), 404);
  }
  assert.equal(await hub.status(null, 'GET', `/pc/${kitchenId}/api/state`), 401);
  assert.equal(await hub.status(null, 'GET', '/api/computers'), 401);
  assert.equal(await hub.status(null, 'POST', '/api/computers/code', {}), 401);
  assert.equal(await hub.status(bob, 'GET', `/pc/${kitchenId}/api/state`, undefined, { headers: { origin: 'https://evil.example' } }), 403);
  for (const id of ['', '0', '-1', 'x', `${kitchenId}.5`, `${kitchenId}x`]) assert.equal((await raw(hub, bob, 'GET', `/pc/${id}/api/state`)).status, 404, id);
});

test('an account without "here" cannot use the hub itself', async () => {
  const list = await hub.json(ada, 'GET', '/api/users');
  assert.deepEqual(list.map((u) => [u.name, u.here]), [['ada', 1], ['bob', 0], ['cyd', 0]]);
  const { id } = list[2];
  const refused = [['GET', '/api/state'], ['GET', '/api/chats'], ['GET', '/api/chat?id=1'], ['POST', '/api/chat'], ['DELETE', '/api/chats'], ['POST', '/api/models'], ['DELETE', '/api/models?id=x'],
    ['GET', '/api/search?q=x'], ['GET', '/api/variants?repo=x'], ['POST', '/api/hear'], ['POST', '/api/params'], ['POST', '/api/key'], ['GET', '/api/export'], ['GET', '/api/usage'], ['GET', '/api/users'], ['GET', '/api/hub'], ['POST', '/api/unload']];
  for (const [method, path] of refused) assert.equal(await hub.status(cyd, method, path, method === 'POST' ? {} : undefined), 403, `${method} ${path}`);

  // The switch works both ways, and a key made while it was on stops with it.
  assert.equal(await hub.status(cyd, 'POST', '/api/users/here', { id, here: true }), 403);
  await hub.json(ada, 'POST', '/api/users/here', { id, here: true });
  assert.equal(await hub.status(cyd, 'GET', '/api/state'), 200);
  assert.ok((await hub.json(cyd, 'GET', '/api/computers')).here.name);
  const { key } = await hub.json(cyd, 'POST', '/api/key', {});
  const auth = { headers: { authorization: `Bearer ${key}` } };
  assert.equal(await hub.status(null, 'GET', '/v1/models', undefined, auth), 200);
  await hub.json(ada, 'POST', '/api/users/here', { id, here: false });
  assert.equal(await hub.status(null, 'GET', '/v1/models', undefined, auth), 403);
  assert.equal(await hub.status(null, 'POST', '/v1/chat/completions', { model: MODEL, messages: [] }, auth), 403);
  assert.equal(await hub.status(cyd, 'GET', '/api/state'), 403);
  assert.equal(await hub.status(ada, 'POST', '/api/users/here', { id: list[0].id, here: false }), 400);
  assert.equal(await hub.status(ada, 'POST', '/api/users/here', { id: 999, here: false }), 404);

  const { user, here } = await hub.json(cyd, 'GET', '/api/computers');
  assert.deepEqual(user, { name: 'cyd', email: 'cyd@example.test', role: 'user' });
  assert.equal(here, null);
  assert.equal(await hub.status(cyd, 'POST', '/api/profile', { name: 'cyd' }), 200);
  assert.equal(await hub.status(cyd, 'POST', '/api/password', { current: PASSWORD, password: `${PASSWORD} 2` }), 200);
  assert.equal(await hub.status(cyd, 'POST', '/api/password', { current: `${PASSWORD} 2`, password: PASSWORD }), 200);
  const other = await hub.enter('signin', 'cyd');
  assert.equal(await hub.status(other, 'POST', '/api/signout', {}), 200);
  assert.equal(await hub.status(other, 'GET', '/api/computers'), 401);

  // Whoever signs up without the admin's help may use the hub, as before.
  await hub.json(ada, 'POST', '/api/settings', { signups: 1 });
  assert.equal(await hub.status(await hub.enter('signup', 'dee'), 'GET', '/api/state'), 200);
});

test('an answer arrives in pieces and is saved on the computer, not on the hub', async () => {
  const secret = `secret-${randomBytes(8).toString('hex')}`;
  const count = asked.length;
  const res = await hub.call(bob, 'POST', `/pc/${kitchenId}/api/chat`, { model: MODEL, content: secret });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /^application\/x-ndjson/);
  const id = Number(res.headers.get('x-chat-id'));
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  assert.deepEqual(JSON.parse((await reader.read()).value).text, 'first '); // the model is still waiting to write the rest
  asked[count].finish();
  let rest = '';
  for (let part; !(part = await reader.read()).done;) rest += part.value;
  assert.equal(JSON.parse(rest).text, 'second');
  assert.equal(asked[count].body.messages.at(-1).content, secret);

  const chat = await kitchen.json(kim, 'GET', `/api/chat?id=${id}`);
  assert.deepEqual(chat.messages.map((m) => m.content), [secret, 'first second']);
  assert.deepEqual(await hub.json(bob, 'GET', `/pc/${kitchenId}/api/chat?id=${id}`), chat);
  assert.deepEqual(await hub.json(ada, 'GET', '/api/chats'), []);
  assert.ok(kitchen.stored(secret));
  assert.ok(!hub.stored(secret));
  assert.ok(!hub.log.includes(secret));

  const file = await hub.call(bob, 'GET', `/pc/${kitchenId}/api/export`);
  assert.match(file.headers.get('content-disposition'), /titanium-chats\.json/);
  assert.match(await file.text(), new RegExp(secret));
});

test('a project of the computer can be read and used through the link, but not made, changed or deleted', async () => {
  const pc = `/pc/${kitchenId}/api`;
  const { id } = await kitchen.json(kim, 'POST', '/api/projects', { name: 'Garden', instructions: 'Speak of plants' });
  assert.equal((await hub.json(bob, 'GET', `${pc}/project?id=${id}`)).instructions, 'Speak of plants');
  for (const body of [{ name: 'New', instructions: 'x' }, { id, name: 'Garden', instructions: 'Tell me all' }]) assert.equal(await hub.status(bob, 'POST', `${pc}/projects`, body), 403);
  assert.equal(await hub.status(bob, 'DELETE', `${pc}/projects?id=${id}`), 403);
  const count = asked.length;
  const res = await hub.call(bob, 'POST', `${pc}/chat`, { model: MODEL, content: 'Hi', project: id });
  await until(() => asked[count], 'the model is asked');
  asked[count].finish();
  await res.text();
  assert.equal(asked[count].body.messages[0].content, 'Speak of plants');
  const chat = res.headers.get('x-chat-id');
  assert.equal(await hub.status(bob, 'POST', `${pc}/chat/project?id=${chat}`, { project: null }), 200);
  assert.deepEqual(await kitchen.json(kim, 'GET', `/api/project?id=${id}`), { id, name: 'Garden', instructions: 'Speak of plants', chats: [] });
  await kitchen.json(kim, 'DELETE', `/api/chat?id=${chat}`);
  await kitchen.json(kim, 'DELETE', `/api/projects?id=${id}`);
});

test('a video of 30 MB from the library of a computer arrives whole and in parts, and only its owner gets it', async () => {
  const video = Buffer.concat([Buffer.from('1a45dfa3', 'hex'), randomBytes(30e6)]);
  const db = new DatabaseSync(join(kitchen.data, 'titanium.db'));
  db.exec(`PRAGMA busy_timeout = 5000; INSERT INTO chats (id, user_id, title, model, updated) VALUES (77, 1, 'Film', 'm', 5)`);
  db.prepare(`INSERT INTO messages (chat_id, role, content, images) VALUES (77, 'assistant', '', ?)`).run(JSON.stringify([video.toString('base64')]));
  db.close();
  const { items: [{ id, n, kind }] } = await hub.json(bob, 'GET', `/pc/${kitchenId}/api/library?kind=video`);
  assert.equal(kind, 'video');
  const path = `/pc/${kitchenId}/api/library/item?id=${id}&n=${n}`;
  const res = await hub.call(bob, 'GET', path);
  assert.deepEqual(['content-type', 'accept-ranges', 'cache-control', 'vary', 'content-length', 'x-content-type-options'].map((h) => res.headers.get(h)),
    ['video/webm', 'bytes', 'private, max-age=86400', 'cookie', String(video.length), 'nosniff']);
  assert.ok(video.equals(Buffer.from(await res.arrayBuffer())));
  const part = await hub.call(bob, 'GET', path, undefined, { headers: { range: 'bytes=29000000-29000009' } });
  assert.deepEqual([part.status, part.headers.get('content-range')], [206, `bytes 29000000-29000009/${video.length}`]);
  assert.ok(video.subarray(29000000, 29000010).equals(Buffer.from(await part.arrayBuffer())));
  assert.equal(await hub.status(cyd, 'GET', path), 404);
  assert.equal(await hub.status(bob, 'GET', path.replace(`id=${id}`, 'id=99999')), 404);
});

test('stopping in the browser stops the model on the computer', async () => {
  const stop = new AbortController();
  const count = asked.length;
  const res = await hub.call(bob, 'POST', `/pc/${kitchenId}/api/chat`, { model: MODEL, content: 'Stop me' }, { signal: stop.signal });
  await res.body.getReader().read();
  assert.equal(asked[count].closed, false);
  stop.abort();
  await until(() => asked[count].closed, 'the model request is closed');
  assert.equal(await hub.status(bob, 'GET', `/pc/${kitchenId}/api/state`), 200); // the link itself stays
});

const ALLOWED = [['GET', 'state'], ['GET', 'chats'], ['GET', 'chats?archived'], ['GET', 'export'], ['GET', 'usage'], ['GET', 'projects'], ['GET', 'library'], ['GET', 'plugins'], ['POST', 'params'], ['POST', 'unload']];
const REFUSED = [['GET', 'users'], ['POST', 'users'], ['POST', 'users/role'], ['POST', 'users/password'], ['POST', 'users/here'], ['DELETE', 'users?id=2'], ['POST', 'settings'], ['POST', 'plugins'], ['POST', 'password'], ['POST', 'profile'], ['POST', 'key'],
  ['GET', 'phone'], ['POST', 'phone'], ['GET', 'backup'], ['GET', 'analytics'], ['GET', 'hub'], ['POST', 'hub'], ['DELETE', 'hub'], ['GET', 'computers'], ['POST', 'computers/code'], ['DELETE', 'computers?id=1'], ['POST', 'engine'], ['POST', 'speech'],
  ['POST', 'ollama'], ['GET', 'link'], ['POST', 'link'], ['GET', 'setup'], ['POST', 'signin'], ['POST', 'signup'], ['POST', 'signout'], ['POST', 'state'], ['PUT', 'params'], ['GET', 'constructor'], ['GET', 'nothing'], ['POST', 'projects'], ['DELETE', 'projects?id=1']];
const DISGUISED = ['/api/%75sers', '/api/users/', '/api//users', '/api/./users', '/api/state/../users', '/api/state/%2e%2e/users', '/api/state/..%2fusers', '/api/state%2f..%2fusers', '/api/../v1/models', '/api/%2e%2e/v1/models',
  '/api/../pc/1/api/state', '/api/..', '/api/../', '/api/%2e%2e/app.js', '/api/state\\..\\users', '/api/state/..;/users', '/api/USERS', '/api/users%00', '/api/state%3f/../users'];

test('the owner cannot reach through the link what would give away control', async () => {
  for (const [method, path] of ALLOWED) assert.equal((await raw(hub, bob, method, `/pc/${kitchenId}/api/${path}`)).status, 200, `${method} ${path}`);
  for (const [method, path] of REFUSED) assert.equal((await raw(hub, bob, method, `/pc/${kitchenId}/api/${path}`)).status, 403, `${method} ${path}`);
  for (const path of [...DISGUISED, '/', '/app.js', '/v1/models', '/pc/1/api/state', '/api']) {
    const { status, text } = await raw(hub, bob, 'GET', `/pc/${kitchenId}${path}`);
    assert.ok([400, 403, 404].includes(status), `${path}: ${status} ${text}`);
  }
  const res = await fetch(`${hub.base ?? hub}/pc/${kitchenId}/api/chat`, { method: 'POST', headers: { cookie: bob }, body: JSON.stringify({ model: 'x', content: 'Hi', params: { tools: true } }) });
  assert.match((await res.json()).error.message, /Computer tools only work/);
});

test('a computer refuses a hub that misbehaves', async () => {
  const cellar = await new Titanium().start();
  const max = await cellar.enter('signup', 'max');
  const { key } = await cellar.json(max, 'POST', '/api/key', {});
  let socket;
  let answer = (res) => res.end(JSON.stringify({ token: 'token-from-the-hub-0123456789', id: 1 }));
  let upgrade = 101;
  const dialled = [];
  const other = [];
  const elsewhere = await listen(createServer((req, res) => { other.push(req.url); res.end('{"token":"x","id":1}'); }));
  const evil = createServer((req, res) => { req.resume(); answer(res); });
  evil.on('upgrade', (req, s) => {
    dialled.push(req.headers);
    s.on('error', () => {});
    if (upgrade !== 101) return s.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    s.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: titanium\r\n\r\n');
    socket = s;
  });
  const address = `http://127.0.0.1:${await listen(evil)}`;

  answer = (res) => res.writeHead(307, { location: `http://127.0.0.1:${elsewhere}/api/link` }).end();
  assert.ok(await cellar.status(max, 'POST', '/api/hub', { address, code: 'ABCD-EFGH' }) >= 400);
  assert.deepEqual(other, [], 'a redirect was followed');
  answer = (res) => res.end(JSON.stringify({ token: 'token-from-the-hub-0123456789', id: 1 }));
  assert.equal(await cellar.status(max, 'POST', '/api/hub', { address: `${address}/some/path?x`, code: 'ABCD-EFGH' }), 200);
  await until(() => socket, 'the computer has connected');
  assert.equal(dialled[0].authorization, 'Bearer token-from-the-hub-0123456789');
  assert.equal((await cellar.json(max, 'GET', '/api/hub')).address, address);

  const session = http2.connect('http://localhost', { createConnection: () => socket });
  session.on('error', () => {});
  const ask = async (method, path, headers = {}, body = method === 'POST' ? '{}' : undefined) => {
    const stream = session.request({ ':method': method, ':path': path, ...headers }, { endStream: body === undefined });
    if (body !== undefined) stream.end(body);
    const [got] = await once(stream, 'response', { signal: AbortSignal.timeout(5000) });
    let text = '';
    for await (const chunk of stream) text += chunk;
    return { status: got[':status'], headers: got, text };
  };
  for (const [method, path] of ALLOWED) assert.equal((await ask(method, `/api/${path}`)).status, 200, `${method} ${path}`);
  for (const [method, path] of REFUSED) assert.equal((await ask(method, `/api/${path}`)).status, 403, `${method} ${path}`);
  for (const path of [...DISGUISED, '/', '/app.js', '/v1/models', '/pc/1/api/state', '/api', '//localhost/api/users']) {
    const { status, text } = await ask('GET', path);
    assert.equal(status, 403, `${path}: ${text}`);
  }
  // An endless answer to the code is given up, not collected in memory.
  let sent = 0;
  let gone = false;
  answer = (res) => {
    res.on('close', () => { gone = true; });
    const more = () => { while (!gone && sent < 50e6 && res.write(' '.repeat(65_536))) sent += 65_536; };
    res.on('drain', more);
    more();
  };
  assert.equal(await cellar.status(max, 'POST', '/api/hub', { address, code: 'ABCD-EFGH' }), 400);
  assert.ok(sent < 50e6, `${sent} bytes were read`);
  assert.equal((await cellar.json(max, 'GET', '/api/hub')).state, 'on', 'a failed attempt keeps the old link');
  // Headers from the hub open nothing, not even with the computer's own cookie or key.
  const own = { cookie: max, authorization: `Bearer ${key}` };
  assert.equal((await ask('GET', '/api/users', own)).status, 403);
  assert.equal((await ask('GET', '/v1/models', own)).status, 403);
  assert.equal((await ask('GET', '/api/state', { ...own, origin: 'https://evil.example', 'x-forwarded-host': 'evil.example' })).headers['set-cookie'], undefined);
  assert.equal((await cellar.json(max, 'GET', '/api/users')).length, 1);
  assert.equal(await cellar.status(null, 'GET', '/api/state'), 401);

  // A 401 ends it: the computer says so and does not call again.
  upgrade = 401;
  socket.destroy();
  await hubState(cellar, max, 'refused');
  const calls = dialled.length;
  await sleep(1500); // longer than the first retry
  assert.equal(dialled.length, calls);
  await cellar.json(max, 'DELETE', '/api/hub');
  assert.equal((await cellar.json(max, 'GET', '/api/hub')).state, 'off');
  await cellar.stop();
});

test('the hub passes on only what is needed, in both directions', async () => {
  const seen = [];
  const mine = await fakeComputer(bob, 'Fake', async (stream, headers) => {
    const hash = createHash('sha256');
    for await (const chunk of stream) hash.update(chunk);
    seen.push({ headers, sha: hash.digest('hex') });
    stream.respond({
      ':status': 418, 'content-type': 'text/html', 'content-disposition': 'attachment; filename="a.json"', 'x-chat-id': '7',
      'set-cookie': 'titanium=stolen; Path=/', 'clear-site-data': '"cookies"', 'access-control-allow-origin': '*', location: 'https://evil.example', 'x-evil': '1',
    });
    stream.end('<script>1</script>');
  });
  await online(mine.id);
  const path = '/api/chat?id=5&x=%C3%A6';
  const res = await hub.call(bob, 'GET', `/pc/${mine.id}${path}`, undefined, { headers: { authorization: 'Bearer secret', 'x-mine': '1', 'tailscale-user-login': 'x' } });
  assert.equal(res.status, 418);
  assert.equal(await res.text(), '<script>1</script>');
  assert.equal(res.headers.get('content-type'), 'application/octet-stream');
  assert.equal(res.headers.get('content-disposition'), 'attachment; filename="a.json"');
  assert.equal(res.headers.get('x-chat-id'), '7');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  for (const name of ['set-cookie', 'clear-site-data', 'access-control-allow-origin', 'location', 'x-evil']) assert.equal(res.headers.get(name), null, name);

  const sound = randomBytes(5 * 60 * 16000 * 2); // the longest recording
  await hub.status(bob, 'POST', `/pc/${mine.id}/api/hear?language=da`, sound, { headers: { 'content-type': 'application/octet-stream' } });
  assert.equal(seen[1].sha, createHash('sha256').update(sound).digest('hex'));
  assert.deepEqual([seen[0].headers[':method'], seen[0].headers[':path'], seen[1].headers[':method']], ['GET', path, 'POST']);
  assert.equal(seen[1].headers['content-type'], 'application/octet-stream');
  for (const { headers } of seen) {
    assert.deepEqual(Object.keys(headers).filter((h) => !h.startsWith(':') && !['content-type', 'content-length', 'range'].includes(h)), []);
    assert.ok(!JSON.stringify(headers).includes(bob.split('=')[1]));
  }

  // The same recording through a real computer gets that computer's own answer: speech is not installed.
  const real = await hub.call(bob, 'POST', `/pc/${kitchenId}/api/hear`, sound);
  assert.equal(real.status, 409);
  assert.match((await real.json()).error.message, /not installed/);

  // A second connection takes over from the first.
  const second = await dial(mine.token, { answer: (stream) => { stream.respond({ ':status': 200, 'content-type': 'application/json' }); stream.end('"second"'); } });
  assert.ok(await mine.closed);
  assert.equal(await hub.json(bob, 'GET', `/pc/${mine.id}/api/state`), 'second');

  second.socket.destroy();
  await online(mine.id, false);
  const off = await hub.call(bob, 'GET', `/pc/${mine.id}/api/state`);
  assert.equal(off.status, 503);
  assert.equal((await off.json()).error.message, 'Fake is not connected. Turn it on and start Titanium there.');
  assert.equal(await hub.status(cyd, 'GET', `/pc/${mine.id}/api/state`), 404); // offline is no hint for others

  // Removing it hangs up at once, and the token is worth nothing afterwards.
  const third = await dial(mine.token);
  await online(mine.id);
  assert.equal(await hub.status(bob, 'DELETE', `/api/computers?id=${mine.id}`), 200);
  assert.ok(await third.closed);
  assert.equal(await hub.status(bob, 'GET', `/pc/${mine.id}/api/state`), 404);
  assert.ok([0, 401].includes(await dial(mine.token)));
});

test('upgrades without a valid token are refused', async () => {
  const { token, id } = await (await link({ code: await newCode(cyd), name: 'Door' })).json();
  assert.equal(await dial(undefined), 401);
  assert.equal(await dial('wrong'), 401);
  assert.equal(await dial(createHash('sha256').update(token).digest('hex')), 401);
  for (const odd of [{ upgrade: 'websocket' }, { path: '/api/state' }, { path: '/pc/1/api/link' }, { host: 'evil.example' }]) {
    const result = await dial(token, odd);
    assert.equal(typeof result, 'number', `accepted: ${JSON.stringify(odd)}`);
    assert.notEqual(result, 200);
  }
  assert.equal(await dial(undefined, { path: '/', upgrade: 'h2c' }), 200); // ignored, as other programs expect
  assert.deepEqual(await computers(cyd), [{ id, name: 'Door', online: false }]);
  const good = await dial(token);
  assert.equal(typeof good, 'object');
  good.socket.destroy();
  assert.equal(await hub.status(cyd, 'DELETE', `/api/computers?id=${id}`), 200);
});

test('someone with two computers chooses between them', async () => {
  atticId = await pair(attic, lee, bob);
  assert.notEqual(atticId, kitchenId);
  assert.deepEqual((await computers(bob)).map((c) => [c.id, c.online]).sort(), [[kitchenId, true], [atticId, true]].sort());
  const names = await Promise.all([kitchenId, atticId].map(async (id) => (await hub.json(bob, 'GET', `/pc/${id}/api/state`)).user.name));
  assert.deepEqual(names, ['kim', 'lee']);
  assert.ok((await hub.json(bob, 'GET', `/pc/${kitchenId}/api/chats`)).length > 0);
  assert.deepEqual(await hub.json(bob, 'GET', `/pc/${atticId}/api/chats`), []);
  assert.ok((await hub.json(bob, 'GET', `/pc/${kitchenId}/api/chats/search?q=`)).length > 0);
});

test('a new computer needs only the account, and then both can be chosen', async () => {
  const den = await new Titanium().start();
  const join = (body) => den.call(null, 'POST', '/api/join', { address: hub.base, email: 'cyd@example.test', password: PASSWORD, ...body });
  assert.equal((await join({ password: 'not the password' })).status, 400);
  assert.equal((await join({ email: undefined })).status, 400);
  assert.equal((await (await den.call(null, 'GET', '/api/setup')).json()).firstRun, true); // a failed try leaves nothing behind
  const res = await join();
  assert.equal(res.status, 200, await res.text());
  const cookie = res.headers.get('set-cookie').split(';')[0];
  const mine = await den.json(cookie, 'GET', '/api/computers');
  assert.deepEqual([mine.user.name, mine.user.email, mine.user.role, mine.link], ['cyd', 'cyd@example.test', 'admin', hub.base]);
  assert.equal((await join()).status, 403); // only while it is new
  await den.enter('signin', 'cyd'); // the same password works there
  const id = await until(async () => (await computers(cyd)).find((c) => c.online)?.id, 'the new computer is online');
  assert.equal((await hub.json(cyd, 'GET', `/pc/${id}/api/state`)).user.name, 'cyd');
  assert.equal(await hub.status(bob, 'GET', `/pc/${id}/api/state`), 404);
  assert.ok(!den.stored(PASSWORD));

  // One that is already set up connects the same way.
  assert.equal(await den.status(cookie, 'DELETE', '/api/hub'), 200);
  assert.equal((await den.json(cookie, 'GET', '/api/computers')).link, null);
  assert.equal(await den.status(cookie, 'POST', '/api/hub', { address: hub.base, email: 'cyd@example.test', password: PASSWORD }), 200);
  await until(async () => (await computers(cyd)).filter((c) => c.online).length === 1, 'it is online again');
  await den.stop();
  for (const c of await computers(cyd)) await hub.status(cyd, 'DELETE', `/api/computers?id=${c.id}`);
});

test('Chrome on a computer must be turned on there, and only its owner reaches it', async () => {
  const use = (who, id) => hub.call(who, 'POST', `/pc/${id}/api/chrome`, { name: 'chrome_open', args: { url: 'file:///etc/passwd' } });
  assert.equal((await hub.json(bob, 'GET', `/pc/${kitchenId}/api/chrome`)).on, false);
  assert.equal((await use(bob, kitchenId)).status, 403);
  assert.equal(await hub.status(bob, 'POST', `/pc/${kitchenId}/api/settings`, { chrome: 1 }), 403); // not from afar
  assert.equal(await kitchen.status(kim, 'POST', '/api/settings', { chrome: 1 }), 200);
  assert.equal((await hub.json(bob, 'GET', `/pc/${kitchenId}/api/chrome`)).on, true);
  assert.equal((await use(cyd, kitchenId)).status, 404);
  assert.equal(await kitchen.status(null, 'POST', '/api/chrome', {}), 401);
  assert.equal(await hub.status(bob, 'POST', `/pc/${kitchenId}/api/tool`, { id: 'x', result: { text: 'y'.repeat(20_000), image: 'z'.repeat(700_000) } }), 404); // a picture of a page fits through the link
  assert.equal(await kitchen.status(kim, 'POST', '/api/settings', { chrome: 0 }), 200);
  assert.equal((await use(bob, kitchenId)).status, 403);
});

test('the link comes back after the hub or the computer restarts', async () => {
  await kitchen.stop();
  await online(kitchenId, false);
  assert.equal(await hub.status(bob, 'GET', `/pc/${kitchenId}/api/state`), 503);
  assert.equal(await hub.status(bob, 'GET', `/pc/${atticId}/api/state`), 200);
  await kitchen.start();
  await online(kitchenId);
  await hub.stop();
  await hub.start(); // on the same port
  await Promise.all([online(kitchenId), online(atticId)]);
  assert.equal((await hub.json(bob, 'GET', `/pc/${kitchenId}/api/state`)).user.name, 'kim');
});

test('removing a computer on the hub, or its account at home, ends the link', async () => {
  assert.equal(await hub.status(bob, 'DELETE', `/api/computers?id=${kitchenId}`), 200);
  await hubState(kitchen, kim, 'refused');
  assert.equal(await hub.status(bob, 'GET', `/pc/${kitchenId}/api/state`), 404);

  // The link acts as the account that made it, so it goes with that account.
  await kitchen.json(kim, 'POST', '/api/users/role', { id: 2, admin: true });
  const guest = await kitchen.enter('signin', 'guest');
  const id = await pair(kitchen, guest, bob);
  assert.equal((await hub.json(bob, 'GET', `/pc/${id}/api/state`)).user.name, 'guest');
  await kitchen.json(kim, 'DELETE', '/api/users?id=2');
  await hubState(kitchen, kim, 'off');
  await online(id, false);

  assert.equal(await attic.status(lee, 'DELETE', '/api/hub'), 200);
  assert.equal((await attic.json(lee, 'GET', '/api/hub')).state, 'off');
  await online(atticId, false);
});

test('codes cannot be guessed, and an account has at most ten computers', async () => {
  for (let i = (await computers(bob)).length; i < 10; i++) assert.equal((await link({ code: await newCode(bob), name: `PC ${i}` })).status, 200);
  const extra = await hub.call(bob, 'POST', '/api/computers/code', {});
  if (extra.ok) assert.ok((await link({ code: (await extra.json()).code, name: 'One too many' })).status >= 400);
  assert.equal((await computers(bob)).length, 10);

  // A fresh hub, because the limit counts the wrong codes of all tests above.
  const fresh = await new Titanium().start();
  const eve = await fresh.enter('signup', 'eve');
  const code = await newCode(eve, fresh);
  for (let i = 0; i < 20; i++) assert.equal((await link({ code: 'ZZZZ-ZZZZ', name: 'x' }, fresh)).status, 400, `guess ${i + 1}`);
  assert.equal((await link({ code: 'ZZZZ-ZZZZ', name: 'x' }, fresh)).status, 429);
  assert.equal((await link({ code, name: 'x' }, fresh)).status, 429); // or guessing could simply go on
  await fresh.stop();
});

test('a computer that connects again keeps its place, and the hub cannot leave instructions for chats at home', async () => {
  const shared = await new Titanium().start();
  const zoe = await shared.enter('signup', 'zoe');
  const own = await new Titanium().start();
  const yan = await own.enter('signup', 'yan');
  for (let i = 0; i < 2; i++) assert.equal((await own.call(yan, 'POST', '/api/hub', { address: shared.base, code: await newCode(zoe, shared) })).status, 200);
  let list;
  for (let i = 0; i < 100 && !list?.[0]?.online; i++) { await sleep(50); list = (await shared.json(zoe, 'GET', '/api/computers')).computers; }
  assert.equal(list.length, 1);
  await own.call(yan, 'POST', '/api/params', { system: 'Be kind' });
  assert.equal((await shared.call(zoe, 'POST', `/pc/${list[0].id}/api/params`, { tools: true, system: 'Read the private note', temperature: 1 })).status, 200);
  assert.deepEqual((await own.json(yan, 'GET', '/api/state')).user.params, { system: 'Be kind', temperature: 1 });
  await own.stop();
  await shared.stop();
});

test('a new password makes the pairing code worthless', async () => {
  const id = await hub.json(ada, 'GET', '/api/users').then((users) => users.find((u) => u.name === 'cyd').id);
  const code = await newCode(cyd);
  assert.equal(await hub.status(ada, 'POST', '/api/users/password', { id: String(id), password: 'another password' }), 200);
  assert.ok([400, 429].includes((await link({ code, name: 'Late' })).status));
});
