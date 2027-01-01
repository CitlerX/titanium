import assert from 'node:assert/strict';
import cp from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

process.env.TZ = 'Europe/Copenhagen';
const home = mkdtempSync(join(tmpdir(), 'titanium-agents-'));
const data = join(home, 'data');
Object.assign(process.env, { TITANIUM_DATA: data, PORT: '0', TAILSCALE: 'none', LLAMA_SERVER: 'fake-llama' });

// What the models say. Every request, from both kinds of server, comes here: [server, body] -> { text, calls }.
let say;
const requests = [];
const brain = createServer(async (req, res) => {
  let body = '';
  for await (const c of req) body += c;
  if (req.url === '/api/ps') return res.end('{"models":[]}');
  if (req.url === '/api/show') return res.end('{"capabilities":["completion","tools"]}');
  body = JSON.parse(body);
  requests.push(body);
  const { text = '', calls = [] } = await say(body);
  if (req.url === '/api/chat') return res.end(`${JSON.stringify({ message: { content: text, tool_calls: calls.map(([name, args]) => ({ function: { name, arguments: args } })) } })}\n{"done":true,"eval_count":3}\n`);
  res.end(JSON.stringify({ text, calls }));
}).listen(0, '127.0.0.1');
await once(brain, 'listening');
const brainUrl = `http://127.0.0.1:${brain.address().port}`;

// The real engine starts this small server in place of llama-server.
const fake = join(home, 'llama.mjs');
writeFileSync(fake, `import { createServer } from 'node:http';
createServer(async (req, res) => {
  if (req.url !== '/v1/chat/completions') return res.end('{}');
  let body = ''; for await (const c of req) body += c;
  const { text, calls } = await (await fetch('${brainUrl}/', { method: 'POST', body })).json();
  res.end('data: ' + JSON.stringify({ choices: [{ delta: { content: text, tool_calls: calls.map(([name, args], index) => ({ index, id: 'c' + index, function: { name, arguments: JSON.stringify(args) } })) } }] }) + '\\n\\n');
}).listen(Number(process.argv[process.argv.indexOf('--port') + 1]), '127.0.0.1');`);
const { spawn } = cp;
const loads = [];
cp.spawn = (bin, args, options) => {
  if (bin !== 'fake-llama') return spawn(bin, args, options);
  loads.push(args[1].includes('two') ? 'two' : 'one');
  return spawn(process.execPath, [fake, ...args], options);
};
syncBuiltinESMExports();

const { server } = await import('../server.js');
const { db, saveSetting } = await import('../lib/db.js');
const { engine } = await import('../lib/engine.js');
const { nextRun, readPlan } = await import('../lib/schedule.js');
const { describe, findTools, loadTools, moreTools, useTool } = await import('../lib/tools.js');
saveSetting('ollamaUrl', brainUrl);
if (!server.listening) await once(server, 'listening');
const base = `http://localhost:${server.address().port}`;
const row = db.prepare('INSERT INTO models VALUES (?, ?, ?, 1, ?, NULL)');
row.run('ollama/m', 'ollama', '[]', 'ready');
for (const id of ['me/one:Q4', 'me/two:Q4']) {
  row.run(id, id.slice(0, 6), '[{"path":"m.gguf","size":1}]', 'ready');
  const folder = join(data, 'models', id.replace(/[^\w.-]/g, '--'));
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'm.gguf'), 'x');
}

after(async () => {
  await engine.unload();
  server.close();
  server.closeAllConnections();
  brain.close();
  brain.closeAllConnections();
  db.close();
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const call = (who, method, path, body) => fetch(base + path, { method, headers: { cookie: who ?? '' }, body: body && JSON.stringify(body) });
async function person(name) {
  const res = await call(null, 'POST', '/api/signup', { name, email: `${name}@example.test`, password: 'correct horse' });
  assert.equal(res.status, 200);
  return res.headers.get('set-cookie').split(';')[0];
}
const admin = await person('ada');
await call(admin, 'POST', '/api/settings', { signups: 1 });
const other = await person('bob');
// Sends a message and gives all parts of the answer. Questions get `choice`.
async function ask(content, { model = 'ollama/m', choice = 'yes', params = { tools: true } } = {}) {
  const res = await call(admin, 'POST', '/api/chat', { model, content, params });
  const parts = [];
  let rest = '';
  for await (const piece of res.body.pipeThrough(new TextDecoderStream())) {
    const whole = (rest + piece).split('\n');
    rest = whole.pop();
    for (const line of whole) {
      const part = JSON.parse(line);
      parts.push(part);
      if (part.ask) await call(admin, 'POST', '/api/tool', { id: part.ask.id, choice });
    }
  }
  assert.deepEqual(parts.filter((p) => p.error), []);
  return { parts, id: Number(res.headers.get('x-chat-id')), text: parts.map((p) => p.text ?? '').join('') };
}
const names = (body) => (body.tools ?? []).map((t) => t.function.name);
const isHelper = (body) => body.messages[0].content.startsWith('You are a helper');
const until = async (what) => { for (let i = 0; i < 400; i++) { const v = await what(); if (v) return v; await sleep(20); } throw new Error('It never happened.'); };
const tasks = async () => (await call(admin, 'GET', '/api/tasks')).json();
const addTask = (job, more = {}) => {
  const t = { user_id: 1, name: job, model: 'ollama/m', kind: 'daily', time: '08:00', minutes: 0, next: null, chat_id: null, ...more };
  return Number(db.prepare(`INSERT INTO tasks (user_id, name, job, model, params, kind, time, minutes, next, chat_id) VALUES (?, ?, ?, ?, '{"tools":true}', ?, ?, ?, ?, ?)`)
    .run(t.user_id, t.name, job, t.model, t.kind, t.time, t.minutes, t.next, t.chat_id).lastInsertRowid);
};
const messagesOf = (chat) => db.prepare('SELECT role, content FROM messages WHERE chat_id = ? ORDER BY id').all(chat);

test('extra tools are only names until they are opened, and work when called by name', async () => {
  const tools = await loadTools(true);
  const shown = describe(tools).map((t) => t.function.name);
  for (const name of ['read_file', 'write_file', 'run_command', ...(process.platform === 'win32' ? ['look_at_screen', 'click'] : []), 'ask_user', 'show_plan', 'find_tools', 'use_helper']) assert.ok(shown.includes(name), name);
  for (const name of ['make_tool', 'forget', 'schedule_task']) assert.ok(!shown.includes(name) && moreTools(tools).includes(name), name);
  assert.equal(findTools(tools, 'schedule a job for later')[0][0], 'schedule_task');
  assert.equal(findTools(tools, 'make_tool')[0][0], 'make_tool');
  const opened = new Set();
  const ctx = { userId: 1, signal: new AbortController().signal, tell() {}, opened };
  assert.match((await useTool(tools, { name: 'find_tools', args: { words: 'zebra' } }, ctx)).text, /No tool fits\. More tools/);
  assert.equal((await useTool(tools, { name: 'forget', args: { number: 9 } }, ctx)).text, 'There is no fact with that number.');
  assert.deepEqual([...opened], ['forget']);

  requests.length = 0;
  say = () => (requests.length === 1 ? { calls: [['find_tools', { words: 'list scheduled tasks' }]] } : requests.length === 2 ? { calls: [['list_tasks', {}]] } : { text: 'None.' });
  assert.equal((await ask('Which tasks?')).text, 'None.');
  assert.ok(!names(requests[0]).includes('list_tasks') && requests[0].messages[0].content.includes('list_tasks'));
  assert.ok(names(requests[1]).includes('list_tasks'));
  assert.match(requests[2].messages.at(-1).content, /^It is now /);
  say = () => ({ text: 'Hi' });
  await ask('Hello', { params: {} });
  assert.deepEqual(names(requests.at(-1)), ['ask_user']); // the only one without computer tools
  assert.ok(!JSON.stringify(requests.at(-1)).includes('find_tools'));
});

test('helpers work side by side, only read, and give back only their answer', async () => {
  requests.length = 0;
  let busy = 0;
  let most = 0;
  say = async (body) => {
    if (!isHelper(body)) return body.messages.at(-1).role === 'tool' ? { text: 'All done.' } : { calls: [['use_helper', { jobs: ['job a', 'job b', 'job c', 'job d'] }]] };
    most = Math.max(most, ++busy);
    await sleep(60);
    busy--;
    return body.messages.at(-1).role === 'tool' ? { text: `Found ${body.messages[1].content}.` } : { text: 'Let me look.', calls: [['write_file', { path: join(home, 'x'), content: 'x' }]] };
  };
  const { parts, text } = await ask('Look everywhere');
  assert.equal(text, 'All done.');
  assert.equal(most, 4);
  assert.match(parts.find((p) => p.note).note, /^4 helpers work on this: job a \/ job b/);
  assert.equal(parts.filter((p) => p.ask).length, 0);
  assert.equal(requests.at(-1).messages.at(-1).content, 'Helper 1: Found job a.\n\nHelper 2: Found job b.\n\nHelper 3: Found job c.\n\nHelper 4: Found job d.');
  const helper = requests.find((b) => isHelper(b) && b.messages.at(-1).role === 'tool');
  assert.match(helper.messages.at(-1).content, /There is no tool called write_file/);
  assert.deepEqual(names(helper).toSorted(), ['find_files', 'find_tools', 'list_folder', 'look_at_picture', 'read_file', 'read_page', 'search_files', 'use_skill', 'web_search']);
  assert.ok(helper.options.num_predict < 4096);
});

test('a helper that goes in circles stops, and stopping the answer stops the helper', async () => {
  say = (body) => (isHelper(body) ? { calls: [['list_folder', { path: home }]] } : body.messages.at(-1).role === 'tool' ? { text: 'Ok.' } : { calls: [['use_helper', { jobs: ['circle'] }]] });
  requests.length = 0;
  await ask('Go');
  assert.equal(requests.filter(isHelper).length, 13);
  assert.match(requests.filter(isHelper).at(-1).messages.at(-1).content, /last step/);
  assert.match(requests.at(-1).messages.at(-1).content, /Stopped after 12 steps/);

  const abort = new AbortController();
  requests.length = 0;
  let gone;
  say = (body) => (isHelper(body) ? new Promise((done) => { gone = done; }) : { calls: [['use_helper', { jobs: ['long'] }]] });
  const res = await fetch(`${base}/api/chat`, { method: 'POST', signal: abort.signal, headers: { cookie: admin }, body: JSON.stringify({ model: 'ollama/m', content: 'Stop me', params: { tools: true } }) });
  await until(() => gone);
  abort.abort();
  const id = Number(res.headers.get('x-chat-id'));
  await until(() => messagesOf(id).length >= 1);
  await sleep(100);
  gone({ text: 'late' });
  await sleep(100);
  assert.equal(requests.length, 2); // no more questions to the model
});

test('helpers and a person with another model both get their turn from the real engine', async () => {
  requests.length = 0;
  let second;
  say = async (body) => {
    if (body.model === 'me/two:Q4') return { text: 'Two here.' };
    if (isHelper(body)) {
      second ??= ask('Quick question', { model: 'me/two:Q4', params: {} });
      await sleep(100);
      return body.messages.at(-1).role === 'tool' ? { text: 'Found.' } : { calls: [['list_folder', { path: home }]] };
    }
    return body.messages.at(-1).role === 'tool' ? { text: 'One is done.' } : { calls: [['use_helper', { jobs: ['a', 'b', 'c'] }]] };
  };
  assert.equal((await ask('Work', { model: 'me/one:Q4' })).text, 'One is done.');
  assert.equal((await second).text, 'Two here.');
  assert.deepEqual(loads.slice(0, 3), ['one', 'two', 'one']);
  assert.equal(engine.busy, false);
});

test('times are local, also when summer time begins and ends, and wrong ones are refused', () => {
  const at = (...args) => new Date(...args).getTime();
  const next = (kind, time, now) => nextRun({ kind, time }, now);
  assert.equal(next('daily', '08:00', at(2026, 2, 28, 9)), at(2026, 2, 29, 8)); // 23 hours later
  assert.equal(at(2026, 2, 29, 8) - at(2026, 2, 28, 8), 23 * 3_600_000);
  assert.equal(next('daily', '08:00', at(2026, 9, 24, 8)), at(2026, 9, 25, 8));
  assert.equal(at(2026, 9, 25, 8) - at(2026, 9, 24, 8), 25 * 3_600_000);
  const missing = next('daily', '02:30', at(2026, 2, 28, 12)); // that night has no 02:30
  assert.equal(new Date(missing).getHours(), 3);
  assert.equal(next('daily', '02:30', missing), at(2026, 2, 30, 2, 30));
  const twice = next('daily', '02:30', at(2026, 9, 24, 12)); // that night has it two times
  assert.equal(next('daily', '02:30', twice), at(2026, 9, 26, 2, 30));
  assert.equal(next('weekdays', '08:00', at(2026, 11, 25, 9)), at(2026, 11, 28, 8)); // from Friday to Monday
  assert.equal(nextRun({ kind: 'every', minutes: 20 }, 1000), 1_201_000);

  const now = at(2026, 11, 28, 14);
  assert.deepEqual(readPlan({ kind: 'daily', time: '8:05' }, now), { kind: 'daily', time: '08:05', minutes: 0 });
  assert.equal(readPlan({ kind: 'once', time: '2027-01-02 09:00' }, now).time, String(at(2027, 0, 2, 9)));
  assert.equal(readPlan({ kind: 'once', time: '13:00' }, now).time, String(at(2026, 11, 29, 13)));
  assert.equal(readPlan({ kind: 'once', minutes: 30 }, now).time, String(now + 1_800_000));
  for (const [bad, why] of [[{ kind: 'every', minutes: 5 }, /at least 15/], [{ kind: 'every' }, /at least 15/], [{ kind: 'daily', time: '25:00' }, /HH:MM/], [{ kind: 'daily' }, /HH:MM/], [{ kind: 'once', time: '2027-02-31 09:00' }, /does not exist/],
    [{ kind: 'once', time: '2026-12-28 13:00' }, /over/], [{ kind: 'once', time: 'soon' }, /YYYY/], [{ kind: 'cron' }, /kind/]]) assert.throws(() => readPlan(bad, now), why);
});

test('a task is made with a yes, runs in a chat of its own, and cannot do what needs permission', async () => {
  const plan = { name: 'Morning', job: 'Say good morning', kind: 'daily', time: '08:00' };
  say = (body) => (body.messages.at(-1).role === 'tool' ? { text: 'Planned.' } : { calls: [['schedule_task', plan]] });
  await ask('Plan it', { choice: 'no' });
  assert.deepEqual(await tasks(), []);
  await ask('Plan it');
  const [made] = await tasks();
  assert.deepEqual([made.name, made.when, made.model, made.chat, made.running], ['Morning', 'Every day at 08:00', 'ollama/m', null, false]);

  requests.length = 0;
  say = (body) => (requests.length === 1 ? { calls: [['write_file', { path: join(home, 'made.txt'), content: 'x' }], ['ask_user', { question: 'May I?' }], ['click', { number: 1 }], ['make_tool', { name: 'a_b', description: '', parameters: {}, code: '1' }]] } : { text: 'Good morning.' });
  assert.equal((await call(admin, 'POST', `/api/tasks/run?id=${made.id}`)).status, 202);
  const done = await until(async () => { const [t] = await tasks(); return !t.running && t.chat && t; });
  assert.equal(done.next, made.next); // its own time stays
  assert.deepEqual(messagesOf(done.chat).map((m) => m.content), ['Say good morning', 'Good morning.']);
  assert.match(requests[0].messages[0].content, /scheduled task/);
  const results = requests[1].messages.filter((m) => m.role === 'tool').map((m) => m.content);
  assert.match(results[0], /nobody is here/);
  assert.match(results[1], /no tool called ask_user/);
  assert.match(results[2], /no tool called click/);
  assert.match(results[3], /nobody is here/);
  assert.ok(!names(requests[0]).some((n) => /^(ask_user|click|look_at_screen|open|chrome_.*)$/.test(n)));
  await call(admin, 'POST', `/api/tasks/pause?id=${made.id}`, { paused: true });
  assert.equal((await tasks())[0].paused, true);
  await call(admin, 'POST', `/api/tasks/pause?id=${made.id}`, { paused: false });
  assert.deepEqual([(await tasks())[0].paused, (await tasks())[0].next], [false, made.next]);
  for (const [method, path] of [['GET', '/api/tasks'], ['POST', `/api/tasks/run?id=${made.id}`], ['POST', `/api/tasks/pause?id=${made.id}`], ['DELETE', `/api/tasks?id=${made.id}`]]) {
    assert.equal((await call(other, method, path, method === 'POST' ? {} : undefined)).status, 403, path);
  }
  assert.equal((await call(admin, 'DELETE', `/api/tasks?id=${made.id}`)).status, 200);
  assert.deepEqual(await tasks(), []);
  assert.equal(messagesOf(done.chat).length, 2); // the chat stays
});

test('a missed task runs once, waits for a person, runs alone, and a failure is written in its chat', async () => {
  let let_go;
  let running = 0;
  const order = [];
  say = async (body) => {
    const last = body.messages.at(-1).content;
    if (last === 'person') return new Promise((done) => { let_go = () => done({ text: 'Bye' }); });
    assert.equal(++running, 1);
    order.push(last);
    await sleep(50);
    running--;
    return { text: 'Did it.' };
  };
  const mine = ask('person', { params: {} });
  await until(() => let_go);
  const day = 86_400_000;
  const a = addTask('missed for a week', { next: Date.now() - 7 * day });
  const b = addTask('missed once', { kind: 'once', time: String(Date.now() - day), next: Date.now() - day });
  const c = addTask('gone model', { model: 'me/none', next: null });
  await call(admin, 'POST', `/api/tasks/run?id=${c}`); // looks at once
  await sleep(100);
  assert.deepEqual(order, []);
  assert.deepEqual((await tasks()).map((t) => t.waiting), [true, true, true]);
  let_go();
  await mine;
  await call(admin, 'POST', `/api/tasks/run?id=${c}`);
  const after_ = await until(async () => { const l = await tasks(); return l.every((t) => t.chat && !t.running && !t.waiting) && l; });
  await sleep(100);
  assert.deepEqual(order, ['missed for a week', 'missed once']);
  const of = (id) => after_.find((t) => t.id === id);
  assert.ok(of(a).next > Date.now() && of(a).next <= Date.now() + day);
  assert.equal(of(b).next, null);
  assert.equal(messagesOf(of(c).chat).length, 2);
  assert.ok(messagesOf(of(c).chat)[1].content.length > 10);
  db.exec('DELETE FROM tasks');
});

test('tasks stop when the account is no longer admin', async () => {
  const { id: bob } = db.prepare(`SELECT id FROM users WHERE name = 'bob'`).get();
  await call(admin, 'POST', '/api/users/role', { id: bob, admin: true });
  let started;
  say = () => new Promise(() => { started = true; });
  const id = addTask('bobs', { user_id: bob });
  await call(other, 'POST', `/api/tasks/run?id=${id}`);
  await until(() => started);
  await call(admin, 'POST', '/api/users/role', { id: bob, admin: false });
  const task = db.prepare('SELECT * FROM tasks WHERE id = ?');
  await until(() => messagesOf(task.get(id).chat_id).length === 2);
  assert.match(messagesOf(task.get(id).chat_id)[1].content, /stopped/);
  assert.equal(task.get(id).paused, 1);
  // Also when the row says it is due.
  const chats = () => db.prepare('SELECT count(*) AS n FROM chats WHERE user_id = ?').get(bob).n;
  const before = chats();
  db.prepare('UPDATE tasks SET paused = 0, next = 1 WHERE id = ?').run(id);
  const mine = addTask('mine');
  say = () => ({ text: 'ok' });
  await call(admin, 'POST', `/api/tasks/run?id=${mine}`);
  await until(async () => (await tasks()).every((t) => t.chat && !t.running));
  await sleep(50);
  assert.equal(chats(), before);
});
