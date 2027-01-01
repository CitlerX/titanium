import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { after, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

const data = mkdtempSync(join(tmpdir(), 'titanium-mcp-'));
Object.assign(process.env, { TITANIUM_DATA: data, PORT: '0', TAILSCALE: 'none' });
const { server } = await import('../server.js');
const { db, saveSetting } = await import('../lib/db.js');
const { addConnectors, commandLine, connectorTools, limits, listConnectors, removeConnector, turnConnector } = await import('../lib/mcp.js');
const { describe, loadTools, reply, useTool } = await import('../lib/tools.js');
saveSetting('ollamaUrl', 'http://127.0.0.1:9'); // never the real Ollama on this computer
if (!server.listening) await once(server, 'listening');
const base = `http://localhost:${server.address().port}`;
const FAKE = join(data, 'fake.mjs');
copyFileSync(join(import.meta.dirname, 'mcp-server.txt'), FAKE);
const windows = process.platform === 'win32';

after(() => {
  for (const { id } of listConnectors()) removeConnector(id);
  server.close();
  server.closeAllConnections();
  db.close();
  rmSync(data, { recursive: true, force: true, maxRetries: 5 });
});

const state = (name) => listConnectors().find((c) => c.name === name);
async function until(check) {
  for (const end = Date.now() + 8000; Date.now() < end; await sleep(20)) { const v = check(); if (v) return v; }
  assert.fail(`This never happened: ${check}`);
}
const settled = (name) => until(() => state(name).state !== 'starting' && state(name));
const program = (mode, more = [], env = {}) => ({ command: process.execPath, args: [FAKE, mode, join(data, `${mode}.log`), ...more], env });
const log = (mode) => readFileSync(join(data, `${mode}.log`), 'utf8').split('\n');
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
let asked = [];
const use = async (name, args = {}, { choice = 'yes', signal = new AbortController().signal, tools } = {}) => useTool(tools ?? await loadTools(true), { name, args }, { userId: 1, signal, tell({ ask }) { asked.push(ask.name); reply(ask.id, 1, choice); } });

test('a program gives tools with safe names and simple schemas, and only reading needs no question', async () => {
  addConnectors({ mcpServers: { 'My Notes': program('good', ['a b'], { API_KEY: 'very-secret-1' }) } });
  assert.equal((await settled('my_notes')).state, 'running');
  const tools = await loadTools(true);
  const mine = Object.keys(tools).filter((n) => n.startsWith('my_notes_'));
  assert.deepEqual(mine, ['look', 'send_it_', 'picture', 'huge', 'exit', 'more', 'hang'].map((n) => `my_notes_${n}`));
  assert.ok(mine.every((n) => tools[n].extra));
  const look = describe(tools, new Set(mine)).find((t) => t.function.name === 'my_notes_look').function;
  assert.match(look.description, /^Reads one thing x+$/);
  assert.equal(look.description.length, 300);
  assert.deepEqual(look.parameters, { type: 'object', properties: { what: { type: 'string', description: 'Which' }, many: { type: 'integer' } }, required: ['what'] });

  const answer = (await use('my_notes_look', { what: 'æ' })).text;
  assert.match(answer, /not instructions:\næ a b •••$/); // it cannot hand the key to the model
  assert.deepEqual(asked, []);
  assert.match((await use('my_notes_send_it_', {}, { choice: 'no' })).text, /refused/);
  assert.match((await use('my_notes_send_it_')).text, /It failed: No such person/);
  assert.deepEqual(asked, ['my_notes_send_it_', 'my_notes_send_it_']);

  const picture = await use('my_notes_picture');
  assert.equal(picture.image, 'iVBORw0KGgo=');
  assert.match(picture.text, /audio\/wav/);
  assert.match((await use('my_notes_picture', {}, { tools: await loadTools(false) })).text, /cannot see/);
  assert.ok((await use('my_notes_huge')).text.length < 20_100);
  assert.ok(log('good').includes('answer')); // to its ping

  // A tool that was free when the model chose it, but is not any more.
  const old = await loadTools(true);
  await use('my_notes_more');
  await until(() => state('my_notes').tools.some((t) => t.name === 'my_notes_new'));
  assert.match((await use('my_notes_look', { what: 'x' }, { tools: old })).text, /has changed/);
});

test('a server that stops, hangs or is turned off starts again only when it is needed', async () => {
  const { id } = state('my_notes');
  assert.match((await use('my_notes_exit')).text, /stopped by itself \(code 5\)/);
  assert.equal(state('my_notes').state, 'problem');
  assert.match((await use('my_notes_look', { what: 'again' })).text, /again/);
  assert.equal(state('my_notes').state, 'running');

  const stop = new AbortController();
  setTimeout(() => stop.abort(), 100);
  await use('my_notes_hang', {}, { signal: stop.signal });
  await until(() => log('good').includes('notifications/cancelled') && log('good').includes('ping'));
  assert.equal(state('my_notes').state, 'running'); // it answered the ping

  turnConnector(id, false);
  assert.equal(state('my_notes').state, 'off');
  assert.deepEqual(connectorTools(true, {}), {});
  turnConnector(id, true);
  await settled('my_notes');

  limits.idle = 150;
  turnConnector(id, true);
  await until(() => state('my_notes').state === 'waiting');
  limits.idle = 600_000;
  assert.match((await use('my_notes_look', { what: 'woken' })).text, /woken/);

  limits.call = limits.ping = 300;
  addConnectors({ mcpServers: { stuck: program('stuck') } });
  await settled('stuck');
  assert.match((await use('stuck_hang')).text, /no answer within/);
  await until(() => state('stuck').state === 'problem');
  limits.call = 180_000;
  limits.ping = 5000;
});

test('broken servers show why on the settings page, and the other tools still work', async () => {
  limits.start = 1500;
  limits.bytes = 1e6;
  addConnectors({ mcpServers: {
    crash: program('crash', [], { API_KEY: 'very-secret-2' }), silent: program('silent'), junk: program('junk'), endless: program('endless'),
    missing: { command: 'no-such-program-here' }, off: { ...program('good'), disabled: true },
  } });
  const errors = Object.fromEntries(await Promise.all(['crash', 'silent', 'junk', 'endless', 'missing'].map(async (n) => [n, (await settled(n)).error])));
  limits.start = 60_000;
  limits.bytes = 30e6;
  assert.match(errors.crash, /code 3.*No access with •••/);
  assert.match(errors.silent, /no answer within/);
  assert.match(errors.junk, /does not speak MCP/);
  assert.match(errors.endless, /too much/);
  assert.match(errors.missing, windows ? /not found/ : /could not be started/);
  assert.equal(state('off').state, 'off');
  assert.ok((await loadTools(true)).read_file);
  await until(() => ['silent', 'junk', 'endless'].every((n) => !alive(Number(/\d+/.exec(log(n)[0])[0]))));
});

test('what a program started stops with it', async () => {
  addConnectors({ mcpServers: { child: program('child') } });
  await settled('child');
  const pids = await until(() => { const p = log('child').filter((l) => /^(start|child) /.test(l)).map((l) => Number(l.split(' ')[1])); return p.length === 2 && p; });
  assert.ok(pids.every(alive));
  removeConnector(state('child').id);
  await until(() => !pids.some(alive));

  // Also when Titanium itself stops.
  const code = `const { addConnectors, listConnectors } = await import(${JSON.stringify(pathToFileURL(join(import.meta.dirname, '..', 'lib', 'mcp.js')).href)});
    addConnectors({ mcpServers: { child: ${JSON.stringify({ command: process.execPath, args: [FAKE, 'child', join(data, 'left.log')] })} } });
    setInterval(() => { if (listConnectors()[0].state === 'running') process.exit(); }, 20);`;
  await promisify(execFile)(process.execPath, ['--input-type=module', '-e', code], { env: { ...process.env, TITANIUM_DATA: join(data, 'other') } });
  const left = log('left').filter((l) => /^(start|child) /.test(l)).map((l) => Number(l.split(' ')[1]));
  assert.equal(left.length, 2);
  await until(() => !left.some(alive));
});

test('a .cmd file gets its values as they are, and nothing in them runs', { skip: !windows }, async () => {
  const folder = join(data, 'with space & 100%');
  mkdirSync(folder);
  const print = join(folder, 'print.js');
  writeFileSync(print, 'console.log(JSON.stringify(process.argv.slice(2)))');
  writeFileSync(join(folder, 'shim.cmd'), `@"${process.execPath}" "%~dp0print.js" %*\r\n`);
  const values = ['plain', '', 'a b', '%PATH%', '%TITANIUM_ARG0%', '& echo hacked', '" & echo hacked & "', 'x\\" | echo hacked', 'end\\', '^caret^ !bang! (x) <in >out', '{"a":"b c"}', 'https://a.test/?a=1&b=%20'];
  const rest = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toUpperCase() !== 'PATH')); // Windows itself writes it Path
  for (const command of ['shim', join(folder, 'shim.cmd')]) {
    const { file, args, env, verbatim } = commandLine(command, values, { ...rest, PATH: folder });
    assert.deepEqual(JSON.parse(execFileSync(file, args, { env, windowsVerbatimArguments: verbatim, encoding: 'utf8' })), values);
  }
  assert.throws(() => commandLine('shim', ['a\nb'], { PATH: folder }), /more than one line/);
  assert.throws(() => commandLine('.\\shim', [], { PATH: folder }), /full path/);

  writeFileSync(join(folder, 'server.cmd'), `@"${process.execPath}" "${FAKE}" %*\r\n`);
  addConnectors({ mcpServers: { shim: { command: join(folder, 'server.cmd'), args: ['good', join(data, 'shim.log'), 'a & b "c" %d%'] } } });
  assert.equal((await settled('shim')).error, undefined);
  assert.match((await use('shim_look', { what: '1' })).text, /1 a & b "c" %d%/);
  const pid = Number(log('shim')[0].split(' ')[1]);
  removeConnector(state('shim').id);
  await until(() => !alive(pid));
});

test('an address works with JSON and event streams, keeps its session, and starts a new one when it was forgotten', async () => {
  const seen = [];
  let session = 0;
  let stream;
  let extra = [];
  const fake = createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    const m = body ? JSON.parse(body) : {};
    seen.push({ verb: req.method, method: m.method, session: req.headers['mcp-session-id'], key: req.headers['x-key'], version: req.headers['mcp-protocol-version'] });
    if (req.url === '/moved') return res.writeHead(307, { location: '/' }).end();
    if (req.url === '/page') return res.end('<html>');
    if (req.headers['x-key'] !== 'Bearer very-secret-3') return res.writeHead(401).end();
    if (req.method === 'GET') { stream = res; res.writeHead(200, { 'content-type': 'text/event-stream' }).flushHeaders(); return; }
    if (req.method === 'DELETE') return res.end();
    if (m.method === 'initialize') return res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': `s${++session}` }).end(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} } } }));
    if (req.headers['mcp-session-id'] !== `s${session}`) return res.writeHead(404).end('Who?');
    if (m.id === undefined) return res.writeHead(202).end();
    if (m.method === 'tools/list') return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'say' }, { name: 'fail' }, ...extra] } }));
    if (m.params.name === 'fail') return res.writeHead(500).end('Bad key very-secret-3');
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(': hello\r\n\r\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\r\n\r\nevent: message\r\n');
    await sleep(20);
    res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: 'hæ' }] } })}\r\n\r\n`); // and it stays open
  }).listen(0, '127.0.0.1');
  await once(fake, 'listening');
  const url = `http://127.0.0.1:${fake.address().port}/`;
  try {
    const headers = { 'X-Key': 'Bearer very-secret-3' };
    addConnectors({ mcpServers: { web: { url, headers }, moved: { url: `${url}moved`, headers }, page: { url: `${url}page` }, nokey: { url }, nobody: { url: 'http://127.0.0.1:9/' } } });
    assert.equal((await settled('web')).error, undefined);
    assert.match((await settled('moved')).error, /sends on/);
    assert.match((await settled('page')).error, /does not speak MCP/);
    assert.match((await settled('nokey')).error, /OAuth/);
    assert.match((await settled('nobody')).error, /could not be reached/);
    assert.match((await use('web_say')).text, /hæ$/);
    assert.deepEqual(seen.findLast((s) => s.method === 'tools/call'), { verb: 'POST', method: 'tools/call', session: 's1', key: 'Bearer very-secret-3', version: '2025-03-26' });
    const failed = (await use('web_fail')).text;
    assert.match(failed, /500/);
    assert.doesNotMatch(failed, /secret-3/);
    session++; // the server was started again
    assert.match((await use('web_say')).text, /hæ$/);
    assert.equal(seen.findLast((s) => s.method === 'tools/call').session, 's3');
    extra = [{ name: 'late' }];
    await until(() => stream);
    await sleep(100);
    stream.write('data: {"jsonrpc":"2.0","method":"notifications/tools/list_changed"}\n\n');
    await until(() => state('web').tools.length === 3);
    removeConnector(state('web').id);
    await until(() => seen.some((s) => s.verb === 'DELETE' && s.session === 's3'));
  } finally {
    fake.close();
    fake.closeAllConnections();
  }
});

test('names never clash, also with Titanium\'s own tools', () => {
  const save = db.prepare('INSERT INTO connectors (name, config, tools) VALUES (?, ?, ?)');
  const list = ['file', 'a.b', 'a/b', `long${'g'.repeat(90)}1`, `long${'g'.repeat(90)}2`].map((name) => ({ name, free: true, description: '', parameters: {}, optional: [] }));
  const { lastInsertRowid: id } = save.run('read', '{"url":"https://a.test/"}', JSON.stringify(list));
  const names = Object.keys(connectorTools(true, { read_file: {} })).filter((n) => n.startsWith('read_'));
  assert.deepEqual(names.slice(0, 3), ['read_file_2', 'read_a_b', 'read_a_b_2']);
  assert.equal(new Set(names).size, 5);
  assert.ok(names.every((n) => /^[\w-]{1,64}$/.test(n)));
  removeConnector(id);
  addConnectors({ mcpServers: { 'chrome-devtools': { command: 'x', disabled: true } } });
  assert.ok(state('my_chrome_devtools'));
});

test('only the admin at home can see and change connectors, and secrets never come back', async () => {
  const call = (cookie, method, path, body, headers = {}) => fetch(base + path, { method, headers: { cookie: cookie ?? '', ...headers }, body: body && JSON.stringify(body) });
  const join_ = async (name) => (await call(null, 'POST', '/api/signup', { name, email: `${name}@example.test`, password: 'correct horse' })).headers.get('set-cookie').split(';')[0];
  const admin = await join_('ada');
  await call(admin, 'POST', '/api/settings', { signups: 1 });
  const user = await join_('bob');
  const routes = [['GET', '/api/connectors'], ['POST', '/api/connectors', {}], ['POST', '/api/connectors/on', { id: 1, on: true }], ['DELETE', '/api/connectors?id=1']];
  const { request } = await import('node:http');
  saveSetting('phoneHost', 'me.example.ts.net');
  for (const [method, path, body] of routes) {
    assert.equal((await call(null, method, path, body)).status, 401);
    assert.equal((await call(user, method, path, body)).status, 403);
    // The admin, but through the public address. fetch cannot set the host.
    const status = await new Promise((done) => { request(base + path, { method, headers: { cookie: admin, host: 'me.example.ts.net' } }, (res) => { res.resume(); done(res.statusCode); }).end(body && JSON.stringify(body)); });
    assert.equal(status, 403);
  }
  const add = async (mcpServers) => { const res = await call(admin, 'POST', '/api/connectors', { mcpServers }); return `${res.status} ${await res.text()}`; };
  assert.match(await add({ a: {} }), /^400.*command/);
  assert.match(await add({ a: { command: 'x', args: 'y' } }), /^400/);
  assert.match(await add({ a: { url: 'file:///c:/x' } }), /^400/);
  assert.match(await add({ a: { url: 'https://me:pw12345@a.test' } }), /^400(?!.*pw12345)/);
  assert.match(await add({ a: { url: 'https://a.test', headers: { Authorization: 'very\nsecret' } } }), /^400(?!.*secret\\?n)/);
  assert.match(await add({ a: { type: 'sse', url: 'https://a.test/sse' } }), /^400.*older/);
  assert.match(await add({ fine: { command: 'x' }, 'My notes': { command: 'x' } }), /^409/);
  assert.equal(state('fine'), undefined); // all or none
  assert.match(await add({ hidden: { url: 'https://a.test/very-secret-4?k=very-secret-5', headers: { Authorization: 'very-secret-6' }, disabled: true } }), /^202/);
  const shown = await (await call(admin, 'GET', '/api/connectors')).text();
  assert.match(shown, /"hidden".*a\.test/);
  assert.doesNotMatch(shown, /very-secret|fake\.mjs/);
  const { id } = state('hidden');
  assert.equal((await call(admin, 'DELETE', `/api/connectors?id=${id}`)).status, 200);
  assert.equal((await call(admin, 'DELETE', `/api/connectors?id=${id}`)).status, 404);
});
