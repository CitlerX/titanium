import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';

const data = mkdtempSync(join(tmpdir(), 'titanium-everyday-'));
const folder = realpathSync.native(mkdtempSync(join(tmpdir(), 'titanium-files-'))); // tools give the real path, and this one can be a link or a short name
Object.assign(process.env, { TITANIUM_DATA: data, PORT: '0', TAILSCALE: 'none' });
const { server } = await import('../server.js');
const { db, run, saveSetting } = await import('../lib/db.js');
saveSetting('ollamaUrl', 'http://127.0.0.1:9'); // never the real Ollama on this computer
const { lineFinder } = await import('../lib/find.js');
const { loadTools, reply, useTool } = await import('../lib/tools.js');
const { parseHits, webSearch } = await import('../lib/websearch.js');
if (!server.listening) await once(server, 'listening');
const base = `http://localhost:${server.address().port}`;
const windows = process.platform === 'win32';
const mac = process.platform === 'darwin';

after(() => {
  server.close();
  server.closeAllConnections();
  db.close();
  for (const f of [data, folder]) rmSync(f, { recursive: true, force: true });
});

const call = (cookie, method, path, body) => fetch(base + path, { method, headers: { cookie }, body: body && JSON.stringify(body) });
async function person(name) {
  const res = await call('', 'POST', '/api/signup', { name, email: `${name}@example.test`, password: 'correct horse' });
  return res.headers.get('set-cookie').split(';')[0];
}
const admin = await person('ada');
await call(admin, 'POST', '/api/settings', { signups: 1 });
const bob = await person('bob');

const tools = await loadTools(true);
let asked = 0;
const use = async (name, args, { userId = 1, choice = 'yes', ...more } = {}) => (await useTool(tools, { name, args }, { userId, ...more, signal: new AbortController().signal,
  tell({ ask }) { asked++; reply(ask.id, userId, choice); } })).text;
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function gone(pid) {
  for (let i = 0; i < 50 && alive(pid); i++) await sleep(100);
  return !alive(pid);
}

test('a search page becomes titles, addresses and texts, without advertisements', async () => {
  const hit = (href, title, text) => `<div class="result"><h2><a rel="nofollow" class="result__a" href="${href}">${title}</a></h2><a class="result__snippet" href="${href}">${text}</a></div>`;
  const page = hit('https://duckduckgo.com/y.js?ad_domain=shop.test', 'Buy', 'Ad')
    + hit('//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.test%2Fa%3Fb%3D1%26c%3D2&amp;rut=1', 'Bikes &amp; <b>wheels</b>', 'It&#x27;s   <b>old</b>') + hit('https://direct.test/', 'Direct', 'Two');
  assert.deepEqual(parseHits(page), [{ title: 'Bikes & wheels', url: 'https://example.test/a?b=1&c=2', text: "It's old" }, { title: 'Direct', url: 'https://direct.test/', text: 'Two' }]);
  const answer = (status, body) => async (url) => { assert.match(url, /^https:\/\/html\.duckduckgo\.com\/html\/\?q=a\+%26b$/); return { status, body }; };
  const { signal } = new AbortController();
  assert.match(await webSearch('a &b', signal, answer(200, page)), /^1\. Bikes & wheels\nhttps:\/\/example\.test/);
  await assert.rejects(webSearch('a &b', signal, answer(202, '<div class="anomaly-modal__mask">')), /Do not try again now\. Use chrome_search/);
  await assert.rejects(webSearch('a &b', signal, answer(500, '')), /error 500/);
  assert.match(await webSearch('a &b', signal, answer(200, 'No results.')), /Nothing was found/);
  const from = performance.now();
  for (const piece of ['class="result__a"', '<', 'class="result__a" href="', 'class="result__a"><']) parseHits(piece.repeat(100_000));
  assert.ok(performance.now() - from < 2000);
});

test('files are searched with regular expressions and lines around, and a slow one is stopped', async () => {
  const file = join(folder, 'a.txt');
  writeFileSync(file, 'one\r\ntwo 22\r\nthree\r\nfour\r\nfive\r\nsix 66');
  assert.equal(await use('search_files', { path: folder, words: '^[a-z]+ \\d+$', regex: true }), `${file}:2: two 22\n${file}:6: six 66`);
  assert.equal(await use('search_files', { path: folder, words: 'TWO', context: 1 }), `${file}-1- one\n${file}:2: two 22\n${file}-3- three`);
  assert.equal(await use('search_files', { path: folder, words: '\\d', regex: true, context: 1 }), `${file}-1- one\n${file}:2: two 22\n${file}-3- three\n--\n${file}-5- five\n${file}:6: six 66`);
  assert.equal(await use('search_files', { path: folder, words: '^[a-z]+' }), 'Not found.');
  assert.match(await use('search_files', { path: folder, words: '(', regex: true }), /Correct it/);
  const { find, stop } = lineFinder('^(a+)+$', true, new AbortController().signal, 500);
  assert.deepEqual(await find(['aa', 'b']), [0]);
  await assert.rejects(find([`${'a'.repeat(60)}!`]), /takes too long/);
  await stop();
});

test('every place can be changed, and a change can be undone and done again', async () => {
  const file = join(folder, 'b.txt');
  mkdirSync(join(folder, 'other'));
  const same = join(folder, 'other', 'b.txt'); // the same name in another folder
  writeFileSync(file, 'x y x');
  writeFileSync(same, 'other x');
  assert.match(await use('edit_file', { path: file, old: 'x', new: 'z' }), /is there 2 times.*set all to true/);
  mkdirSync(join(data, 'undo'), { recursive: true });
  const day = 24 * 3600_000;
  const name = (days) => `${Date.now() - days * day}-${'0a'.repeat(8)}-b.txt`;
  const [old, recent] = [name(31), name(29)];
  const older = `${Date.now() - 400 * day}-b.txt`; // from a Titanium that kept them for ever
  for (const n of [old, recent, older, 'mine.txt']) writeFileSync(join(data, 'undo', n), '');
  asked = 0;
  assert.equal(await use('edit_file', { path: file, old: 'x', new: 'z', all: true }), 'Changed in 2 places.');
  await use('edit_file', { path: same, old: 'x', new: 'z' });
  const left = readdirSync(join(data, 'undo'));
  assert.deepEqual([old, recent, older, 'mine.txt'].map((n) => left.includes(n)), [false, true, true, true]);
  assert.match(await use('undo_change', { path: file }), /earlier version is back/);
  assert.deepEqual([readFileSync(file, 'utf8'), readFileSync(same, 'utf8')], ['x y x', 'other z']);
  await use('undo_change', { path: file });
  assert.equal(readFileSync(file, 'utf8'), 'z y z');
  assert.match(await use('undo_change', { path: join(folder, 'a.txt') }), /No earlier version/);
  assert.equal(asked, 0);
  // Making a file again, or changing a script, is asked about.
  rmSync(file);
  assert.match(await use('undo_change', { path: file }, { choice: 'no' }), /refused/);
  await use('undo_change', { path: join(folder, 'x.ps1') }, { choice: 'no' });
  assert.equal(asked, 2);
  assert.match(await use('undo_change', { path: join(data, 'titanium.db') }), /closed to tools/);
});

test('JavaScript runs without a question, but cannot write, use the network or read what it was not given', async () => {
  const file = join(folder, 'n.txt');
  writeFileSync(file, '4');
  asked = 0;
  assert.equal((await use('run_javascript', { code: "const { readFileSync } = await import('node:fs'); return Number(readFileSync(args.path, 'utf8')) * 2;", path: file })).trim(), '8');
  const made = join(folder, 'made.txt');
  assert.match(await use('run_javascript', { code: `const { writeFileSync } = await import('node:fs'); writeFileSync(${JSON.stringify(made)}, 'x');` }), /ERR_ACCESS_DENIED/);
  assert.ok(!existsSync(made));
  assert.match(await use('run_javascript', { code: `const { readFileSync } = await import('node:fs'); return readFileSync(${JSON.stringify(file)}, 'utf8');` }), /ERR_ACCESS_DENIED/);
  assert.match(await use('run_javascript', { code: 'return 1;', path: join(data, 'titanium.db') }), /closed to tools/);
  if (process.allowedNodeEnvironmentFlags.has('--allow-net')) {
    assert.match(await use('run_javascript', { code: `return (await fetch('${base}/api/setup')).status;` }), /It failed/);
    assert.equal(asked, 0);
  }
});

test('a command runs on in the background, only for the person who started it, and stops with its children', { skip: !windows && !mac, timeout: 60_000 }, async () => {
  const script = join(folder, 'work.mjs');
  writeFileSync(script, "console.error('starting'); console.log('pid', process.pid); setTimeout(() => console.log('Ready æ'), 1500); setInterval(() => {}, 1000);");
  asked = 0;
  assert.match(await use('start_command', { command: 'Remove-Item x' }, { choice: 'no' }), /refused/);
  assert.equal(asked, 1);
  const first = await use('start_command', { command: `${windows ? '& ' : ''}'${process.execPath}' '${script}'` });
  assert.equal(asked, 2);
  const number = Number(/^Command (\d+) still running/.exec(first)[1]);
  const rest = await use('read_command', { number, words: 'ready æ', seconds: 20 });
  assert.match(rest, /Ready æ/);
  assert.match(first + rest, /starting/); // what a program writes to the error output does not stop it
  const pid = Number(/pid (\d+)/.exec(first + rest)[1]);
  assert.match(await use('read_command', { number }), /No new output/);
  assert.match(await use('list_commands', {}), new RegExp(`^${number}\\. still running`, 'm'));
  assert.equal(await use('list_commands', {}, { userId: 2 }), 'No commands were started.');
  for (const name of ['read_command', 'stop_command']) assert.match(await use(name, { number }, { userId: 2 }), /no command with that number/);
  assert.ok(alive(pid));
  assert.match(await use('stop_command', { number }), /is stopped/);
  assert.ok(await gone(pid));

  const done = await use('start_command', { command: "echo 'hello'" });
  const it = Number(/^Command (\d+)/.exec(done)[1]);
  const all = done + await use('read_command', { number: it, words: 'never', seconds: 20 });
  assert.match(all, /hello/); // in the first part, or in the second on a busy computer
  assert.match(all, /ended with code 0\. The words did not appear/);
  const many = await Promise.all(Array.from({ length: 5 }, () => use('start_command', { command: 'sleep 60' })));
  assert.match(await use('start_command', { command: 'sleep 60' }), /5 commands are running already/);
  await Promise.all(many.map((m) => use('stop_command', { number: Number(/^Command (\d+)/.exec(m)[1]) })));
});

test('background commands stop when Titanium stops', { skip: !windows && !mac, timeout: 60_000 }, async () => {
  const own = mkdtempSync(join(tmpdir(), 'titanium-exit-'));
  const code = `const { loadTools } = await import(${JSON.stringify(new URL('../lib/tools.js', import.meta.url).href)});
    const tools = await loadTools(true); const signal = new AbortController().signal;
    const first = await tools.start_command.run({ command: "${windows ? '& ' : ''}'" + process.execPath + "' '" + process.env.SCRIPT + "'" }, signal, { userId: 1 });
    console.log(first, await tools.read_command.run({ number: 1, words: 'ready', seconds: 20 }, signal, { userId: 1 })); process.exit();`;
  const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', code], { env: { ...process.env, TITANIUM_DATA: own, SCRIPT: join(folder, 'work.mjs') }, windowsHide: true });
  assert.ok(await gone(Number(/pid (\d+)/.exec(stdout)[1])));
  rmSync(own, { recursive: true, force: true });
});

test('on a Mac every command asks, and what it started stops with it', { skip: !mac, timeout: 60_000 }, async () => {
  asked = 0;
  assert.equal(await use('run_command', { command: 'echo "$((20 + 3)) æ"; echo wrong >&2; exit 4' }), '23 æ\nwrong\n(It ended with code 4.)');
  assert.equal(await use('run_command', { command: 'true' }), 'Done.');
  assert.match(await use('run_command', { command: 'ls' }, { choice: 'no' }), /refused/);
  assert.equal(asked, 3);
  const pidFile = join(folder, 'left.pid');
  const stop = new AbortController();
  const running = tools.run_command.run({ command: `sleep 300 & echo $! > '${pidFile}'` }, stop.signal); // the shell ends, the sleep does not
  for (let i = 0; i < 50 && !existsSync(pidFile); i++) await sleep(100);
  await sleep(300);
  const pid = Number(readFileSync(pidFile, 'utf8'));
  assert.ok(alive(pid));
  stop.abort();
  await assert.rejects(running, /abort/i);
  assert.ok(await gone(pid));
});

test('on a Mac files go to the Trash, and a change to what can run later is asked about', { skip: !mac }, async () => {
  const name = `titanium "test" ${process.pid}.txt`;
  const trash = join(homedir(), '.Trash');
  try {
    for (const words of ['first', 'second']) {
      writeFileSync(join(folder, name), words);
      assert.equal(await use('delete_file', { path: join(folder, name) }), 'Moved to the Trash.');
      assert.ok(!existsSync(join(folder, name)));
    }
    assert.equal(readdirSync(trash).filter((f) => f.startsWith(name.slice(0, -4))).length, 2); // the second did not replace the first
  } finally {
    for (const f of readdirSync(trash)) if (f.startsWith(name.slice(0, -4))) rmSync(join(trash, f));
  }
  assert.match(await use('delete_file', { path: join(folder, 'not there.txt') }), /It failed/);
  asked = 0;
  for (const [file, mode] of [['.zshrc', 0o644], ['work.sh', 0o644], ['program', 0o755], ['plain.txt', 0o644]]) {
    writeFileSync(join(folder, file), 'old', { mode });
    await use('edit_file', { path: join(folder, file), old: 'old', new: 'new' }, { choice: 'no' });
  }
  assert.equal(asked, 3);
  assert.equal(readFileSync(join(folder, 'plain.txt'), 'utf8'), 'new');
});

test('earlier chats are found and read, but only a person\'s own', async () => {
  const add = (id, user, ...messages) => {
    run('INSERT INTO chats (id, user_id, title, model, updated) VALUES (?, ?, ?, ?, ?)', id, user, `Chat of ${user}`, 'm', 1_700_000_000_000);
    messages.forEach((m, i) => run('INSERT INTO messages (chat_id, role, content) VALUES (?, ?, ?)', id, i % 2 ? 'assistant' : 'user', m));
  };
  add(101, 1, 'Hvad er en ÆBLEKAGE?', 'A cake with apples.');
  add(102, 2, 'Secret æblekage');
  add(103, 1, 'What did we say about æblekage?');
  const found = await use('search_chats', { words: 'er æblekage' }, { chatId: 103 });
  assert.match(found, /Chat 101, .*2023: Chat of 1\nuser: Hvad er en ÆBLEKAGE/);
  assert.doesNotMatch(found, /102|103|Secret/);
  assert.match(await use('search_chats', { words: '%' }), /No earlier chat/);
  assert.match(await use('read_chat', { number: 101, start: 2 }), /2 messages\n\n2\. assistant: A cake with apples\.$/);
  for (const number of [102, 999]) assert.match(await use('read_chat', { number }), /no chat with that number/);
});

test('skills are saved after a question, listed for the model, and changed only by those who may use tools', async () => {
  const skill = { name: 'weekly-report', description: 'Writes my\nreport: every week', text: 'Be brief.\r\n---\r\nSign it.' };
  asked = 0;
  await use('save_skill', skill, { choice: 'no' });
  assert.ok(!existsSync(join(data, 'skills')));
  assert.match(await use('save_skill', skill), /is saved/);
  assert.equal(asked, 2);
  assert.equal(await use('use_skill', { name: 'weekly-report' }), 'Be brief.\n---\nSign it.');
  for (const name of ['../../x', 'a/b', 'A', 'con', 'a.', '', null, 'x'.repeat(61)]) {
    assert.match(await use('save_skill', { ...skill, name }), /Use only lower case/, String(name));
    assert.match(await use('use_skill', { name }), /Use only lower case/);
  }
  assert.match(await use('use_skill', { name: 'none' }), /no skill with that name/);
  // One written by hand, and a folder that is not a skill.
  mkdirSync(join(data, 'skills', 'by-hand'));
  writeFileSync(join(data, 'skills', 'by-hand', 'SKILL.md'), '\uFEFF---\r\nname: by-hand\r\ndescription: >\r\n  Two\r\n  lines\r\nlicense: MIT\r\n---\r\nText');
  mkdirSync(join(data, 'skills', 'empty'));
  const { skillHint } = await import('../lib/skills.js');
  assert.match(await skillHint(), /\n- by-hand: Two lines\n- weekly-report: Writes my report: every week$/);

  for (const [method, path, body] of [['GET', '/api/skills'], ['POST', '/api/skills', skill], ['DELETE', '/api/skills?name=weekly-report']]) assert.equal((await call(bob, method, path, body)).status, 403);
  assert.equal((await call(admin, 'POST', '/api/skills', { ...skill, text: 'New' })).status, 200);
  assert.equal((await call(admin, 'POST', '/api/skills', { ...skill, text: '' })).status, 400);
  assert.deepEqual((await (await call(admin, 'GET', '/api/skills')).json()).map((s) => s.text), ['Text', 'New']);
  assert.equal((await call(admin, 'DELETE', '/api/skills?name=..')).status, 400);
  assert.equal((await call(admin, 'DELETE', '/api/skills?name=weekly-report')).status, 200);
  assert.deepEqual((await (await call(admin, 'GET', '/api/skills')).json()).map((s) => s.name), ['by-hand']);
});

test('with tools on, the model is told the day and the skills', async () => {
  let seen;
  const ollama = createServer(async (req, res) => {
    let body = '';
    for await (const part of req) body += part;
    if (req.url === '/api/tags') return res.end('{"models":[{"name":"m","size":1,"details":{}}]}');
    if (req.url !== '/api/chat') return res.end('{"capabilities":["completion","tools"],"models":[]}');
    seen = JSON.parse(body);
    res.end('{"message":{"content":"Hi"}}\n{"done":true,"eval_count":1}\n');
  }).listen(0, '127.0.0.1');
  await once(ollama, 'listening');
  saveSetting('ollamaUrl', `http://127.0.0.1:${ollama.address().port}`);
  try {
    await call(admin, 'POST', '/api/ollama');
    await (await call(admin, 'POST', '/api/chat', { model: 'ollama/m', content: 'Hello', params: { tools: true } })).text();
    assert.match(seen.messages[0].content, new RegExp(`Today is \\w+,? .*${new Date().getFullYear()}\\. The time zone is \\S+[\\s\\S]*- by-hand: Two lines`));
    assert.ok(seen.tools.some((t) => t.function.name === 'web_search'));
    await (await call(admin, 'POST', '/api/chat', { model: 'ollama/m', content: 'Hello', params: {} })).text();
    assert.equal(seen.messages[0].role, 'user');
  } finally {
    saveSetting('ollamaUrl', 'http://127.0.0.1:9');
    ollama.closeAllConnections();
    ollama.close();
  }
});
