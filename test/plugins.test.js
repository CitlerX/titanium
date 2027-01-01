import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

const data = mkdtempSync(join(tmpdir(), 'titanium-plugins-'));
Object.assign(process.env, { TITANIUM_DATA: data, PORT: '0', TAILSCALE: 'none', GRAPHIFY: join(data, 'graphify') });
// Only so that the tools for code projects are there. It is never started.
for (const [folder, name] of [['Scripts', 'graphify.exe'], ['bin', 'graphify']]) {
  mkdirSync(join(data, 'graphify', folder), { recursive: true });
  writeFileSync(join(data, 'graphify', folder, name), '');
}
const { db, run, saveSetting } = await import('../lib/db.js');

let say = () => ({ text: 'Hi' }); // what the model answers: { text, calls }
const requests = [];
const ollama = createServer(async (req, res) => {
  let body = '';
  for await (const c of req) body += c;
  if (req.url !== '/api/chat') return res.end('{"capabilities":["completion","tools"],"models":[]}');
  requests.push(JSON.parse(body));
  const { text = '', calls = [] } = await say(requests.at(-1));
  res.end(`${JSON.stringify({ message: { content: text, tool_calls: calls.map(([name, args]) => ({ function: { name, arguments: args } })) } })}\n{"done":true,"eval_count":1}\n`);
}).listen(0, '127.0.0.1');
await once(ollama, 'listening');
saveSetting('ollamaUrl', `http://127.0.0.1:${ollama.address().port}`);
saveSetting('autoTest', 0);
saveSetting('signups', 1);
run(`INSERT INTO models VALUES ('ollama/m', 'ollama', '[]', 1, 'ready', NULL)`);

const { server } = await import('../server.js');
const { PLUGINS, UNUSABLE, isOn } = await import('../lib/plugins.js');
const { useChrome } = await import('../lib/chrome.js');
const { askUser, chromeTools, forHelpers, loadTools, moreTools, reply, unattended, useTool } = await import('../lib/tools.js');
if (!server.listening) await once(server, 'listening');
const base = `http://localhost:${server.address().port}`;
after(() => {
  for (const s of [server, ollama]) { s.close(); s.closeAllConnections(); }
  db.close();
  rmSync(data, { recursive: true, force: true });
});

const call = (cookie, method, path, body) => fetch(base + path, { method, headers: { cookie }, body: body && JSON.stringify(body) });
const person = async (name) => (await call('', 'POST', '/api/signup', { name, email: `${name}@example.test`, password: 'correct horse' })).headers.get('set-cookie').split(';')[0];
const admin = await person('ada');
const bob = await person('bob');
const turn = async (id, on) => assert.equal((await call(admin, 'POST', '/api/plugins', { id, on })).status, 200);
const ask = async (params) => { requests.length = 0; return (await call(admin, 'POST', '/api/chat', { model: 'ollama/m', content: 'Hello', params })).text(); };
const prompt = (r = requests[0]) => r.messages.find((m) => m.role === 'system')?.content ?? '';
const names = (r = requests[0]) => (r.tools ?? []).map((t) => t.function.name);
const until = async (what) => { for (let i = 0; i < 400; i++) { const v = await what(); if (v) return v; await sleep(20); } throw new Error('It never happened.'); };

// Not on the page, because the others need them.
const ALWAYS = ['show_plan', 'find_tools'];

test('every tool is in exactly one plugin', async () => {
  const there = Object.keys({ ...await loadTools(true), ...chromeTools(true), ask_user: askUser }).toSorted();
  const listed = [...PLUGINS.flatMap((p) => p.tools), ...ALWAYS].filter((name) => !UNUSABLE.includes(name)).toSorted();
  assert.deepEqual(there, listed, 'Put a new tool in one plugin in lib/plugins.js, and check what the plugin says about asking first.');
  assert.equal(new Set(PLUGINS.map((p) => p.id)).size, PLUGINS.length);
});

test('what a plugin says about asking fits its tools', async () => {
  const tools = { ...await loadTools(true), ...chromeTools(true) };
  // When this changes, read what the plugin says in lib/plugins.js again. run_javascript depends on the version of Node.
  const those = (fits) => Object.keys(tools).filter((n) => n !== 'run_javascript' && fits(tools[n].free)).toSorted();
  assert.deepEqual(those((free) => typeof free === 'function'), ['drag', 'edit_file', 'run_command', 'start_command', 'undo_change'].filter((n) => !UNUSABLE.includes(n)));
  assert.deepEqual(those((free) => !free), ['delete_file', 'make_document', 'make_tool', 'move_file', 'save_skill', 'schedule_task', 'write_file']);
  const asking = PLUGINS.filter((p) => p.id === 'screen' || p.tools.some((n) => tools[n].free !== true && n !== 'run_javascript'));
  assert.deepEqual(asking.map((p) => p.id), ['files', 'documents', 'commands', 'screen', 'skills', 'tasks', 'made']);
  for (const p of PLUGINS) assert.equal(/\bAsks (only )?before/.test(p.asks), asking.includes(p), p.id);
});

test('only those who may use tools can turn a plugin on or off, and everything is on from the start', async () => {
  const list = await (await call(bob, 'GET', '/api/plugins')).json();
  assert.equal(list.length, PLUGINS.length);
  assert.ok(list.every((p) => p.on && p.name && p.about && p.asks && !p.tools));
  assert.equal((await call('', 'GET', '/api/plugins')).status, 401);
  assert.equal((await call(bob, 'POST', '/api/plugins', { id: 'files', on: false })).status, 403);
  assert.equal((await call(admin, 'POST', '/api/plugins', { id: 'nothing', on: false })).status, 404);
  assert.equal((await call(admin, 'POST', '/api/plugins', { id: 'files', on: 0 })).status, 400);
  assert.ok(isOn('files'));
});

test('a plugin that is off is gone everywhere, and a call to it gives a plain sentence', async () => {
  const before = { ...await loadTools(true), ...chromeTools(true) }; // of an answer that was going on when it was turned off
  const ctx = { userId: 1, signal: new AbortController().signal, opened: new Set(), tell() { assert.fail('No question may be asked.'); } };
  for (const p of PLUGINS) {
    await turn(p.id, false);
    const all = { ...await loadTools(true), ...chromeTools(true) };
    for (const tools of [all, forHelpers(all), unattended(all)]) assert.deepEqual(p.tools.filter((n) => n in tools || String(moreTools(tools)).split(/\W+/).includes(n)), [], p.id);
    for (const tools of [before, all]) for (const name of p.tools) assert.match((await useTool(tools, { name, args: {} }, ctx)).text, /^Not done: .* turned off on this computer\./, name);
    await turn(p.id, true);
    assert.deepEqual(Object.keys({ ...await loadTools(true), ...chromeTools(true) }), Object.keys(before));
  }
  assert.equal(ctx.opened.size, 0);
  await turn('files', false);
  assert.doesNotMatch((await useTool(await loadTools(true), { name: 'find_tools', args: { words: 'undo_change' } }, ctx)).text, /^undo_change:/);
  const read = { name: 'run_javascript', args: { code: 'return "read"', path: import.meta.dirname } };
  const yes = { ...ctx, tell: ({ ask }) => reply(ask.id, 1, 'yes') }; // Node 24 cannot close the network to it, so there it asks first
  assert.match((await useTool(await loadTools(true), read, yes)).text, /“Files” is turned off/);
  await turn('files', true);
  assert.equal((await useTool(await loadTools(true), read, yes)).text.trim(), 'read');
});

test('locked JavaScript cannot end another program or open its debugger', async () => {
  const other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: ['ignore', 'ignore', 'pipe'] });
  try {
    let said = '';
    other.stderr.setEncoding('utf8').on('data', (d) => { said += d; });
    await once(other, 'spawn');
    await sleep(300);
    const ctx = { userId: 1, signal: new AbortController().signal, opened: new Set(), tell: (part) => part.ask && reply(part.ask.id, 1, 'yes') };
    const tools = await loadTools(true);
    const codes = ['process.kill(PID)', 'process._kill(PID, 9)', '(await import("node:process")).kill(PID)', 'process.getBuiltinModule("process").kill(PID)', 'process._debugProcess(PID)', 'process.binding("process_wrap")', 'process._linkedBinding("x")', 'process.constructor.prototype.kill(PID)'];
    for (const text of await Promise.all(codes.map(async (code) => (await useTool(tools, { name: 'run_javascript', args: { code: code.replace('PID', other.pid) } }, ctx)).text))) assert.match(text, /TypeError/);
    await sleep(300);
    assert.deepEqual([other.exitCode, other.signalCode, said], [null, null, '']);
  } finally { other.kill(); }
});

test('tools the model made go with their plugin, and stay on the disk', async () => {
  mkdirSync(join(data, 'tools'), { recursive: true });
  writeFileSync(join(data, 'tools', 'add_up.json'), JSON.stringify({ name: 'add_up', description: 'Adds', parameters: {}, code: 'return "3"', locked: true }));
  const before = await loadTools(true);
  assert.ok(before.add_up);
  await turn('made', false);
  assert.ok(!('add_up' in await loadTools(true)));
  assert.match((await useTool(before, { name: 'add_up', args: {} }, { userId: 1, signal: new AbortController().signal })).text, /turned off/);
  await turn('made', true);
  assert.ok((await loadTools(true)).add_up);
});

test('the prompt of a chat names nothing that is off', async () => {
  await call(admin, 'POST', '/api/skills', { name: 'my-report', description: 'Writes it', text: 'Be brief.' });
  run('INSERT INTO memories (user_id, text) VALUES (1, ?)', 'Likes tea');
  await ask({ tools: true });
  for (const word of [/make_tool/, /web_search/, ...(UNUSABLE.length ? [] : [/focus_window/]), /my-report/, /Likes tea/]) assert.match(prompt(), word);
  assert.doesNotMatch(prompt(), /chrome/);
  for (const id of ['made', 'web', 'screen', 'skills', 'memory']) await turn(id, false);
  await ask({ tools: true });
  assert.doesNotMatch(prompt(), /make_tool|web_search|read_page|focus_window|my-report|use_skill|Likes tea|remember/);
  assert.match(prompt(), /show_plan[\s\S]*find_tools/);
  for (const id of ['made', 'web', 'screen', 'skills', 'memory']) await turn(id, true);

  await ask({ tools: true, chrome: true });
  assert.match(prompt(), /chrome tools first/);
  await turn('chrome', false);
  await ask({ tools: true, chrome: true });
  assert.ok(!/chrome/i.test(prompt()) && !names().some((n) => n.startsWith('chrome_')));
  // Nothing is left to use in a chat with only Chrome and questions.
  await turn('questions', false);
  await ask({ chrome: true });
  assert.deepEqual([requests[0].tools, prompt()], [undefined, '']);
  await turn('questions', true);
  await ask({});
  assert.deepEqual(names(), ['ask_user']);
  await turn('chrome', true);
});

test('Chrome on this computer refuses steps while its plugin is off, whatever computer they come from', async () => {
  saveSetting('chrome', 1);
  await turn('chrome', false);
  assert.equal((await (await call(admin, 'GET', '/api/chrome')).json()).on, false);
  assert.throws(() => useChrome({ name: 'chrome_open', args: {} }), /under Plugins/);
  await turn('chrome', true);
  assert.equal((await (await call(admin, 'GET', '/api/chrome')).json()).on, true);
  saveSetting('chrome', 0);
});

test('a plugin turned off in the middle of an answer is closed from the next step on', async () => {
  say = async () => {
    if (requests.length > 1) return { text: 'Done.' };
    await turn('files', false);
    return { calls: [['list_folder', { path: tmpdir() }]] };
  };
  await ask({ tools: true });
  assert.match(requests[1].messages.at(-1).content, /“Files”, which is turned off/);
  assert.ok(names(requests[0]).includes('list_folder') && !names(requests[1]).includes('list_folder'));
  await turn('files', true);
  say = () => ({ text: 'Hi' });
});

test('planned tasks wait while scheduled tasks are off, and one that runs is stopped', async () => {
  const add = (name) => Number(run(`INSERT INTO tasks (user_id, name, job, model, params, kind, time, minutes, next) VALUES (1, ?, 'x', 'ollama/m', '{"tools":true}', 'daily', '08:00', 0, 1)`, name).lastInsertRowid);
  const tasks = async () => (await call(admin, 'GET', '/api/tasks')).json();
  await turn('tasks', false);
  const id = add('missed');
  requests.length = 0;
  const refused = await call(admin, 'POST', `/api/tasks/run?id=${id}`);
  assert.equal(refused.status, 409);
  assert.match((await refused.json()).error.message, /under Plugins/);
  await sleep(5500); // the clock is looked at every five seconds
  assert.equal(requests.length, 0);
  assert.deepEqual((await tasks()).map((t) => [t.waiting, t.off, t.last]), [[false, true, null]]);

  await turn('tasks', true);
  let started;
  say = () => new Promise(() => { started = true; });
  assert.equal((await call(admin, 'POST', `/api/tasks/run?id=${id}`)).status, 202);
  await until(() => started);
  await turn('tasks', false);
  const [done] = await until(async () => { const l = await tasks(); return !l[0].running && l; });
  assert.match(db.prepare('SELECT content FROM messages WHERE chat_id = ? ORDER BY id DESC').get(done.chat).content, /turned off/);
  db.exec('DELETE FROM tasks');
  await turn('tasks', true);
});

test('every icon on the page exists', () => {
  const read = (name) => readFileSync(new URL(`../public/${name}`, import.meta.url), 'utf8');
  const icons = new Map([.../const ICONS = \{([\s\S]*?)\}/.exec(read('plugins.js'))[1].matchAll(/(\w+): '(\w+)'/g)].map((m) => [m[1], m[2]]));
  assert.deepEqual([...icons.keys()], PLUGINS.map((p) => p.id));
  for (const name of icons.values()) assert.ok(read('index.html').includes(`<symbol id="i-${name}"`), name);
});
