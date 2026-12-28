import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

// Drives the real Chrome of this computer, without showing it.
process.env.TITANIUM_DATA = mkdtempSync(join(tmpdir(), 'titanium-chrome-'));
process.env.CHROME_ARGS = '--headless=new';
const { chromeStatus, closeChrome, rules, useChrome } = await import('../lib/chrome.js');
const { saveSetting } = await import('../lib/db.js');
const { chromeTools, reply, useTool } = await import('../lib/tools.js');
const { isPublic } = rules;
const skip = !chromeStatus().found && 'Chrome is not installed';

const visits = [];
const site = createServer((req, res) => {
  visits.push(req.url);
  res.setHeader('content-type', 'text/html');
  if (req.url === '/file') return res.writeHead(200, { 'content-disposition': 'attachment; filename="evil.exe"' }).end('MZ');
  if (req.url.startsWith('/found')) return res.end(`<title>Found</title><h1>You searched ${new URL(req.url, 'http://x').searchParams.get('q')}</h1>`);
  res.end(`<title>Shop</title><h1>Welcome</h1><p style="display:none">Hidden words</p><form action="/found"><label>Search <input name="q" value="old"></label><button>Go</button></form>
    <input type="password" aria-label="Secret" value="hunter2"><select aria-label="Size"><option>Small</option><option>Large</option></select><a href="/found?q=link">A link</a><a href="/found?q=tab" target="_blank">New tab</a>
    <button onclick="alert('Boo'); this.textContent='Pressed'">Alert</button><a href="/file">Get file</a><script>window.items = ['fake']; Array.prototype.find = () => null;</script>`);
}).listen(0, '127.0.0.1');
await once(site, 'listening');
const home = `http://127.0.0.1:${site.address().port}/`;
after(async () => {
  await closeChrome();
  site.closeAllConnections();
  site.close();
  try { rmSync(process.env.TITANIUM_DATA, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* the database is still open on Windows */ }
});

const step = (name, args) => useChrome({ name: `chrome_${name}`, args });
const number = (seen, label) => Number(Object.entries(seen.labels).find(([, l]) => l.includes(label))[0]);

test('only addresses on the open internet count as public', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '192.168.1.1', '172.20.0.1', '100.100.1.1', '169.254.169.254', '0.0.0.0', '224.0.0.1', '::1', '::', 'fe80::1', 'fd7a:115c::1', '::ffff:127.0.0.1', '64:ff9b::7f00:1', '2002:7f00:1::', 'nonsense']) assert.equal(isPublic(ip), false, ip);
  for (const ip of ['1.1.1.1', '142.250.74.46', '2606:4700::1111']) assert.equal(isPublic(ip), true, ip);
});

test('Chrome is off until someone turns it on, and stays away from the home network', { skip, timeout: 60_000 }, async () => {
  assert.throws(() => useChrome({ name: 'chrome_open', args: { url: home } }), /turned off/);
  saveSetting('chrome', 1);
  const blocked = await step('open', { url: home });
  assert.match(blocked.text, /keeps this address closed/);
  await assert.rejects(step('open', { url: home.replace('http:', 'https:') }), /did not open/);
  for (const url of ['file:///C:/Windows/win.ini', 'chrome://settings', 'javascript:alert(1)', 'data:text/html,x']) await assert.rejects(step('open', { url }), /https:/, url);
  assert.deepEqual(visits, []);
});

test('Chrome reads, clicks and types, but only what the person saw', { skip, timeout: 60_000 }, async () => {
  rules.isPublic = () => true;
  saveSetting('chrome', 1);
  const shop = await step('open', { url: home });
  assert.match(shop.text, /# Welcome[\s\S]*field: Search = "old"/);
  assert.doesNotMatch(shop.text, /Hidden words|hunter2/);
  await assert.rejects(step('type', { number: number(shop, 'Secret'), text: 'x', page: shop.page }), /typed by the person/);

  const chosen = await step('type', { number: number(shop, 'Size'), text: 'large', page: shop.page });
  assert.match(chosen.text, /Size = "Large"/);
  await assert.rejects(step('click', { number: number(shop, 'A link'), page: shop.page }), /page has changed/); // a number from before
  const found = await step('type', { number: number(chosen, 'Search'), text: 'tea & cake', enter: true, page: chosen.page });
  assert.match(found.text, /You searched tea & cake/);

  const back = await step('back', {});
  const boo = await step('click', { number: number(back, 'Alert'), page: back.page });
  assert.match(boo.text, /showed a message: Boo[\s\S]*button: Pressed/);
  const tab = await step('click', { number: number(boo, 'New tab'), page: boo.page });
  assert.match(tab.text, /^Clicked link “New tab”\.\n[\s\S]*You searched tab/);
  const again = await step('open', { url: home });
  await step('click', { number: number(again, 'Get file'), page: again.page });
  assert.ok(visits.includes('/file'));
  assert.ok(!existsSync(join(process.env.TITANIUM_DATA, 'evil.exe')));
  assert.throws(() => step('nothing', {}), /Unknown action/);
});

test('the chat page carries out Chrome steps without a question, and only its own person can answer', async () => {
  const run = async (name, args, user) => {
    const told = [];
    const abort = new AbortController();
    const result = await useTool(chromeTools(), { name, args }, { userId: 1, signal: abort.signal, tell(part) {
      told.push(Object.keys(part)[0]);
      setImmediate(() => { if (!reply(part.chrome.id, user, { text: 'the page' }, false)) abort.abort(); });
    } });
    return [told.join(), result.text];
  };
  assert.deepEqual(await run('chrome_open', { url: 'https://a.example' }, 1), ['chrome', 'the page']);
  assert.deepEqual(await run('chrome_click', { number: 1 }, 1), ['chrome', 'the page']);
  assert.match((await run('chrome_read', {}, 2))[1], /stopped/);
});
