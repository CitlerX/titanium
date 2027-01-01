import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { promisify } from 'node:util';
import { lines } from '../public/lines.js';

// Never touches the real mouse, keys, clipboard or windows: the screen script is replaced or only compiled. Chrome runs without a window.
process.env.TITANIUM_DATA = mkdtempSync(join(tmpdir(), 'titanium-computer-'));
Object.assign(process.env, { CHROME_ARGS: '--headless=new', PORT: '0', TAILSCALE: 'none' });
const { chromeStatus, closeChrome, rules, useChrome } = await import('../lib/chrome.js');
const { db, run, saveSetting } = await import('../lib/db.js');
saveSetting('ollamaUrl', 'http://127.0.0.1:9'); // never the real Ollama on this computer
const { keyCodes } = await import('../lib/keys.js');
const { makeScreen } = await import('../lib/screen.js');
const { chromeTools, loadTools, reply, useTool } = await import('../lib/tools.js');
const skip = !chromeStatus().found && 'Chrome is not installed';
const script = join(import.meta.dirname, '..', 'lib', 'screen.ps1');

const site = createServer((req, res) => {
  res.setHeader('content-type', 'text/html');
  if (req.url === '/long') return res.end(`<title>Long</title><p style="position:sticky;top:0">Bar</p>${Array.from({ length: 900 }, (_, i) => `<p>Line ${i} of the page <a href="/#${i}">link ${i}</a></p>`).join('')}`);
  if (req.url === '/frame') return res.end('<title>Frame</title><iframe src="/"></iframe><script>onload = () => document.querySelector("iframe").focus()</script>');
  res.end(`<title>Home</title><p id="p">Start</p><input aria-label="Name"><input type="password" aria-label="Secret"><input autocomplete="cc-number" aria-label="Card"><button onmouseover="p.textContent='Menu is open'">Menu</button>
    <a href="/long" target="_blank">New tab</a><script>addEventListener('keydown', (e) => { p.textContent = 'Got ' + [e.ctrlKey, e.shiftKey, e.key, e.code].join(' '); });</script>`);
}).listen(0, '127.0.0.1');
await once(site, 'listening');
const home = `http://127.0.0.1:${site.address().port}/`;
after(async () => {
  await closeChrome();
  site.closeAllConnections();
  site.close();
  db.close();
  rmSync(process.env.TITANIUM_DATA, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

test('keys are written the way people write them', () => {
  assert.deepEqual(['w', 'shift', 'ctrl+shift+A', 'f12', 'down', '7'].map(keyCodes), [[87], [16], [17, 16, 65], [123], [40], [55]]);
  for (const bad of ['win', 'a+b', '', 'ctrl+', 'constructor']) assert.throws(() => keyCodes(bad), /Write keys/, bad);
});

// A screen without a computer behind it. `fails` is what the next real step throws.
function fake(app = 'paint') {
  const did = [];
  const item = (kind, name, more) => ({ kind, name, value: '', x: 50, y: 20, secret: false, enabled: true, on: false, ...more });
  const it = { did, fails: null };
  it.screen = makeScreen(async (code, { script: _, chat, ...values }, { signal } = {}) => {
    did.push({ ...values, code, stoppable: !!signal });
    if (values.do === 'release') return '';
    if (it.fails && values.do !== 'look') throw it.fails;
    if (!values.do) return 'copied text';
    return `\n${JSON.stringify({ front: 7, windows: [{ id: 7, title: 'Drawing', app }], box: [100, 200, 1100, 700], image: 'png', items: [item('Button', 'Red'), item('Button', 'Blue', { x: 300 }), item('Button', 'Far', { side: 'below' }), item('Edit', 'Password', { secret: true })] })}`;
  });
  return it;
}

test('the new screen steps check what the model saw and say what they did', async () => {
  const { did, screen } = fake();
  const { signal } = new AbortController();
  for (const step of ['hover', 'drag', 'zoom']) await assert.rejects(async () => screen[step]({ number: 1, to_number: 2 }, signal), /There is no window/, step);
  await screen.look({}, signal);
  const last = () => did.at(-1);

  assert.match((await screen.drag({ number: 1, to_x: 500, to_y: 1000 }, signal)).text, /^Dragged button “Red” to the place x 500 y 1000\. In front now: Drawing/);
  assert.deepEqual([last().kind, last().name, last().to, last().window], ['Button', 'Red', { x: 600, y: 700 }, 7]);
  await screen.drag({ x: 0, y: 0, to_number: 2 }, signal);
  assert.deepEqual([last().x, last().y, last().to.name], [100, 200, 'Blue']);
  await assert.rejects(async () => screen.drag({ number: 1, to_number: 4 }, signal), /must be in view/);
  await assert.rejects(async () => screen.drag({ number: 1, to_number: 9 }, signal), /not on the screen/);
  await assert.rejects(async () => screen.drag({ number: 1 }, signal), /Give a number/);
  await assert.rejects(async () => screen.hover({ number: 3 }, signal), /typed by the person/);

  assert.match((await screen.hover({ number: 2 }, signal)).text, /^Moved the mouse to button “Blue”/);
  for (const [args, times] of [[{}, 1], [{ double: true }, 2], [{ triple: true }, 3]]) { await screen.click({ number: 1, ...args }, signal); assert.equal(last().times, times); }
  await screen.hold({ keys: 'shift+w', seconds: 99 }, signal);
  assert.deepEqual([last().codes, last().ms], [[16, 87], 10_000]);
  const near = await screen.zoom({ x: 500, y: 500, size: 200 }, signal);
  assert.deepEqual([last().x, last().y, last().width, last().height, near.image], [600, 450, 200, 100, 'png']);
  await screen.wait({ seconds: 3 }, signal);
  assert.deepEqual([last().do, last().ms], ['wait', 3000]);
  assert.ok(!did.some((d) => d.do === 'release'));

  assert.equal(await screen.readClipboard({}, signal), 'copied text');
  await screen.writeClipboard({ text: '$(x) “y”' }, signal);
  assert.deepEqual([last().text, /\$\(x\)/.test(last().code)], ['$(x) “y”', false]); // the text is a value, never code
  await assert.rejects(screen.writeClipboard({ text: '\n'.repeat(20_000) }, signal), /too long/);
});

test('a held key or button is let go when the step is stopped or fails', async () => {
  for (const [step, args, codes] of [['drag', { number: 1, to_number: 2 }, [1]], ['hold', { keys: 'ctrl+w', seconds: 5 }, [17, 87]]]) {
    const it = fake();
    const abort = new AbortController();
    await it.screen.look({}, abort.signal);
    it.fails = new Error('Stopped halfway');
    abort.abort();
    await assert.rejects(it.screen[step](args, abort.signal), /Stopped halfway/);
    const { do: what, codes: freed, stoppable } = it.did.at(-1);
    assert.deepEqual([what, freed, stoppable], ['release', codes, false]); // the stop must not stop this one too
  }
});

test('terminals stay closed, and dragging files is asked about', { skip: process.platform !== 'win32' && 'Only on Windows' }, async () => {
  const terminal = fake('WindowsTerminal').screen;
  const { signal } = new AbortController();
  await terminal.look({}, signal);
  assert.throws(() => terminal.hold({ keys: 'enter' }, signal), /run_command/);
  assert.throws(() => terminal.click({ x: 1, y: 1, button: 'right' }, signal), /run_command/);
  assert.equal(terminal.movesFiles(signal), false);
  const files = fake('explorer').screen;
  await files.look({}, signal);
  assert.equal(files.movesFiles(signal), true);
  const asked = [];
  const tools = { drag: { ...(await loadTools(true)).drag, free: (a, s) => !files.movesFiles(s) } };
  assert.match((await useTool(tools, { name: 'drag', args: {} }, { userId: 1, signal, tell({ ask }) { asked.push(ask.name); reply(ask.id, 1, 'no'); } })).text, /refused/);
  assert.deepEqual(asked, ['drag']);
  assert.ok(!('zoom' in await loadTools(false)) && 'zoom' in await loadTools(true));
});

test('the screen script is valid and its program compiles', { skip: process.platform !== 'win32' && 'Only on Windows' }, async () => {
  // Runs only the part that defines the program, and then only lists its steps.
  const { stdout } = await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `$ErrorActionPreference='Stop'; $e=$null; $t=[Management.Automation.Language.Parser]::ParseFile($env:SCRIPT,[ref]$null,[ref]$e); if($e.Count){throw $e[0].Message}
    $define=$t.EndBlock.Statements[0].Extent.Text; if($define -notmatch '^Add-Type'){throw 'Not the program'}; & ([scriptblock]::Create($define)); ([Desk].GetMethods() | ForEach-Object Name) -join ' '
    @($t.FindAll({$args[0] -is [Management.Automation.Language.SwitchStatementAst]},$true))[0].Clauses | ForEach-Object { $_.Item1.Value }`], { env: { ...process.env, SCRIPT: script }, windowsHide: true });
  for (const name of ['Up', 'Drag', 'Hold', 'Look', 'hover', 'drag', 'hold', 'zoom', 'wait']) assert.match(stdout, new RegExp(`\\b${name}\\b`));
  const text = readFileSync(script, 'utf8');
  assert.equal(text.match(/finally \{ Up\(/g).length, 2);
});

const step = (name, args) => useChrome({ name: `chrome_${name}`, args });
const number = (seen, label) => Number(Object.entries(seen.labels).find(([, l]) => l.includes(label))[0]);

test('a script that moves the mouse is not run and not asked about, but points to the tool', { skip: process.platform !== 'win32' && 'Only on Windows' }, async () => {
  const { loadTools, useTool } = await import('../lib/tools.js');
  const tools = await loadTools(true);
  assert.ok(tools.move_mouse.free === true && !tools.move_mouse.extra);
  const asked = [];
  const ctx = { signal: new AbortController().signal, opened: new Set(), tell: (part) => asked.push(part), alone: true };
  for (const command of ['[W.M]::SetCursorPos(5, 5); Remove-Item C:/nothing', '[System.Windows.Forms.Cursor]::Position = New-Object System.Drawing.Point(1, 2)']) {
    for (const name of ['run_command', 'start_command']) assert.match((await useTool(tools, { name, args: { command } }, ctx)).text, /^Not run\. Use move_mouse/);
  }
  assert.equal((await useTool(tools, { name: 'run_command', args: { command: 'Remove-Item C:/nothing' } }, ctx)).refused, true); // everything else still asks
  assert.deepEqual(asked, []);
});

test('Chrome goes forward, hovers, presses keys and keeps out of secret fields', { skip, timeout: 60_000 }, async () => {
  rules.isPublic = () => true;
  saveSetting('chrome', 1);
  await step('open', { url: home });
  await step('open', { url: `${home}long` });
  await assert.rejects(step('forward', {}), /no later page/);
  assert.match((await step('back', {})).text, /Start/);
  assert.match((await step('forward', {})).text, /Line 0/);
  const old = await step('back', {});
  const open = await step('hover', { number: number(old, 'Menu'), page: old.page });
  assert.match(open.text, /^Moved the mouse to button “Menu”\.\n[^]*Menu is open/);
  await assert.rejects(step('hover', { number: 1, page: old.page }), /page has changed/);

  assert.match((await step('keys', { keys: 'ctrl+shift+b' })).text, /Got true true B KeyB/);
  assert.match((await step('keys', { keys: 'pagedown' })).text, /Got false false PageDown PageDown/);
  let seen = await step('click', { number: number(open, 'Name'), page: open.page + 2 });
  seen = await step('keys', { keys: 'x' });
  assert.match(seen.text, /field: Name = "x"/);
  await step('keys', { keys: 'ctrl+a' });
  assert.match((await step('keys', { keys: 'y' })).text, /field: Name = "y"/);
  for (const keys of ['ctrl+v', 'ctrl+shift+v', 'ctrl+c', 'shift+delete']) await assert.rejects(step('keys', { keys }), /Copy and paste are closed/, keys);
  await assert.rejects(step('keys', { keys: 'win+r' }), /Write keys/);
  await step('keys', { keys: 'tab' }); // now in the password field
  for (const keys of ['a', 'enter', 'ctrl+z']) await assert.rejects(step('keys', { keys }), /typed by the person/, keys);
  await step('keys', { keys: 'tab' }); // the card number
  await assert.rejects(step('keys', { keys: '4' }), /typed by the person/);
  assert.match((await step('keys', { keys: 'shift+tab' })).text, /Got false true Tab Tab/);
  await step('open', { url: `${home}frame` });
  await assert.rejects(step('keys', { keys: 'a' }), /typed by the person/);
});

test('Chrome scrolls, finds words, waits and takes a picture that fits', { skip, timeout: 60_000 }, async () => {
  rules.isPublic = () => true;
  saveSetting('chrome', 1);
  await step('open', { url: `${home}long` });
  const down = await step('scroll', { direction: 'down', pages: 3 });
  assert.match(down.text, /^Scrolled down\.\n[^]*From what is in view, in part \d+ of \d+\n\nLine [1-9]\d* of/);
  assert.match((await step('scroll', { direction: 'up', pages: 20 })).text, /^Scrolled up[^]*Line 0 /);
  assert.match((await step('scroll', { direction: 'up' })).text, /^It cannot scroll further up/);
  const found = await step('find', { words: 'LINE 700' });
  assert.match(found.text, /\nPart \d+: [^]*Line 700 of the page \[\d+ link: link 700\]/);
  assert.match(found.text, /There are more|Part/);
  const at = Number(/\[(\d+) link: link 700\]/.exec(found.text)[1]);
  assert.equal(found.labels[at], 'link “link 700”');
  assert.match((await step('find', { words: 'elephant' })).text, /It is not on the page/);
  assert.match((await step('wait', { seconds: 0.5 })).text, /^Waited 0\.5 seconds\.\n[^]*Line 0/);
  const look = await step('look', {});
  assert.match(look.image, /^\/9j\//);
  assert.ok(JSON.stringify({ id: 'x'.repeat(36), result: { text: look.text, image: look.image } }).length < 1 << 20);
});

test('Chrome tabs keep their numbers, and closed addresses stay closed in them', { skip, timeout: 60_000 }, async () => {
  rules.isPublic = () => true;
  saveSetting('chrome', 1);
  const first = await step('open', { url: home });
  const list = await step('tabs', { do: 'list' });
  const own = Number(/Tab (\d+) \(this one\): Home/.exec(list.text)[1]);
  const second = await step('tabs', { do: 'open', url: `${home}long` });
  const tab = Number(/Tab (\d+) \(this one\): Long/.exec(second.text)[1]);
  assert.match(second.text, new RegExp(`^Opened a new tab\\.\nTab ${own}: Home`));
  await assert.rejects(step('click', { number: 1, page: first.page }), /page has changed/);
  assert.match((await step('tabs', { do: 'switch', tab: own })).text, new RegExp(`Tab ${own} \\(this one\\)[^]*Start`));
  assert.match((await step('tabs', { do: 'close', tab })).text, /^Closed tab/);
  await assert.rejects(step('tabs', { do: 'switch', tab }), /no tab with that number/);
  await assert.rejects(step('tabs', { do: 'close', tab: own }), /only tab/);
  for (const url of ['file:///C:/Windows/win.ini', 'chrome://settings', 'javascript:alert(1)', undefined]) await assert.rejects(step('tabs', { do: 'open', url }), /https:/);
  rules.isPublic = () => false;
  assert.match((await step('tabs', { do: 'open', url: home })).text, /keeps this address closed/);
});

test('a picture from Chrome reaches only a model that sees', async () => {
  const run = async (name, image) => useTool(chromeTools(true), { name, args: {} }, { userId: 1, signal: new AbortController().signal, tell: ({ chrome }) => reply(chrome.id, 1, { text: 'the page', image }, false) });
  assert.deepEqual(await run('chrome_look', '/9j/4AAQ'), { text: 'the page', image: '/9j/4AAQ' });
  assert.deepEqual(await run('chrome_look', '<svg>'), { text: 'the page' });
  assert.deepEqual(await run('chrome_wait', '/9j/4AAQ'), { text: 'the page' });
  assert.ok(!('chrome_look' in chromeTools(false)) && 'chrome_find' in chromeTools(false));
});

test('the picture goes from the chat page to the model, and a model without eyes is not offered it', async () => {
  const { server } = await import('../server.js');
  if (!server.listening) await once(server, 'listening');
  let sees = true;
  let seen = [];
  const ollama = createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    if (req.url === '/api/show') return res.end(JSON.stringify({ capabilities: sees ? ['vision'] : [] }));
    seen.push(JSON.parse(body));
    res.end(seen.length === 1
      ? `${JSON.stringify({ message: { content: '', tool_calls: [{ function: { name: 'chrome_look', arguments: {} } }] } })}\n{"done":true,"eval_count":4}\n`
      : '{"message":{"content":"A shop."}}\n{"done":true,"eval_count":3}\n');
  }).listen(0, '127.0.0.1');
  await once(ollama, 'listening');
  saveSetting('ollamaUrl', `http://127.0.0.1:${ollama.address().port}`);
  run(`INSERT OR REPLACE INTO models VALUES ('ollama/m', 'ollama', '[]', 1, 'ready', NULL)`);
  let cookie = '';
  const call = (path, body) => fetch(`http://localhost:${server.address().port}${path}`, { method: 'POST', headers: { cookie }, body: JSON.stringify(body) });
  try {
    cookie = (await call('/api/signup', { name: 'ada', email: 'ada@example.test', password: 'correct horse' })).headers.get('set-cookie').split(';')[0];
    const image = `/9j/${'A'.repeat(699_996)}`; // the largest that chrome_look gives
    for (sees of [true, false]) {
      seen = [];
      let text = '';
      for await (const line of lines((await call('/api/chat', { model: 'ollama/m', content: 'What is it?', params: { chrome: true } })).body)) {
        const part = JSON.parse(line);
        text += part.text ?? '';
        if (part.chrome) assert.equal((await call('/api/tool', { id: part.chrome.id, result: { text: 'the page', image } })).status, 200);
      }
      assert.equal(text, 'A shop.');
      const pictures = seen[1].messages.flatMap((m) => m.images ?? []);
      if (sees) assert.ok(pictures.length === 1 && pictures[0] === image);
      else assert.deepEqual([pictures, /no tool called chrome_look/.test(seen[1].messages.at(-1).content)], [[], true]);
    }
  } finally {
    for (const s of [ollama, server]) { s.close(); s.closeAllConnections(); }
  }
});
