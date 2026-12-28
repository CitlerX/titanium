import { spawn } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { request as requestSafe } from 'node:https';
import { BlockList, connect, isIP } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { DATA, setting } from './db.js';
import { UserError } from './errors.js';

// Lets a model, on this computer or another one, use a Chrome window here.
// It has its own profile, so it is not signed in anywhere and never sees the person's own tabs.
const PART = 6000; // characters of a page the model gets at a time
const IDLE = 10 * 60_000; // then Chrome closes and gives its memory back

const { env } = process;
const PLACES = {
  win32: [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA].filter(Boolean).flatMap((p) => [`${p}\\Google\\Chrome\\Application\\chrome.exe`, `${p}\\Microsoft\\Edge\\Application\\msedge.exe`])
    .sort((a, b) => a.includes('Edge') - b.includes('Edge')),
  darwin: ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', join(homedir(), 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome')],
  linux: ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser'],
};
const findChrome = () => env.CHROME || PLACES[process.platform]?.find((p) => existsSync(p));

/* Network: everything Chrome loads goes through here, so no page can reach this computer or the home network. */

const closed = new BlockList();
for (const [net, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3]]) closed.addSubnet(net, bits, 'ipv4');
const open6 = new BlockList(); // the public part of IPv6, without the ranges that wrap an IPv4 address
open6.addSubnet('2000::', 3, 'ipv6');
const wrapped = new BlockList();
for (const [net, bits] of [['2001::', 23], ['2002::', 16]]) wrapped.addSubnet(net, bits, 'ipv6');
export const rules = { // an object, so the tests can open pages on this computer
  isPublic: (ip) => (isIP(ip) === 4 ? !closed.check(ip, 'ipv4') : isIP(ip) === 6 && open6.check(ip, 'ipv6') && !wrapped.check(ip, 'ipv6')),
};

// The address that was checked is the one connected to; a second lookup could give another answer.
async function publicAddress(host) {
  const found = await lookup(host.replace(/^\[|\]$/g, ''), { all: true });
  if (!found.length || !found.every((a) => rules.isPublic(a.address))) throw new Error('Closed address');
  return found[0].address;
}

// Reads a web page without Chrome, with the same closed addresses. At most 3 MB, so a page cannot fill the memory.
export async function getPage(address, signal) {
  let url = URL.parse(address);
  for (let hop = 0; hop < 10; hop++) {
    if (!/^https?:$/.test(url?.protocol)) throw new Error('Give an address starting with https://.');
    const host = await publicAddress(url.hostname).catch((e) => { throw e.message === 'Closed address' ? new Error('Addresses on this computer and the home network are closed to this tool.') : new Error(`There is no website at ${url.hostname}.`); });
    const secure = url.protocol === 'https:';
    const res = await new Promise((resolve, reject) => {
      (secure ? requestSafe : request)({ host, port: url.port || (secure ? 443 : 80), path: url.pathname + url.search, signal, agent: false,
        ...(secure && isIP(url.hostname) === 0 && { servername: url.hostname }), headers: { host: url.host, 'user-agent': 'Mozilla/5.0' } }, resolve).on('error', reject).end();
    });
    if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
      res.destroy();
      url = URL.parse(res.headers.location, url);
      continue;
    }
    const parts = [];
    let size = 0;
    for await (const part of res) {
      parts.push(part);
      if ((size += part.length) > 3e6) break;
    }
    return { status: res.statusCode, url: url.href, body: Buffer.concat(parts).toString() };
  }
  throw new Error('That address sends visitors in circles.');
}

async function startProxy() {
  const sockets = new Set();
  const proxy = createServer(async (req, res) => {
    try {
      const url = new URL(req.url);
      if (url.protocol !== 'http:') throw new Error('Not http');
      const host = await publicAddress(url.hostname);
      const out = request({ host, port: url.port || 80, method: req.method, path: url.pathname + url.search, headers: { ...req.headers, host: url.host }, agent: false }, (answer) => {
        res.writeHead(answer.statusCode, answer.headers);
        answer.on('error', () => res.destroy());
        answer.pipe(res);
      });
      out.on('error', () => res.destroy());
      res.on('close', () => out.destroy());
      req.pipe(out);
    } catch {
      res.writeHead(403).end('Titanium keeps this address closed.');
    }
  });
  proxy.on('connect', async (req, socket, head) => {
    socket.on('error', () => {});
    try {
      const url = new URL(`http://${req.url}`);
      const out = connect(Number(/:(\d+)$/.exec(req.url)?.[1] ?? 443), await publicAddress(url.hostname));
      sockets.add(out);
      out.on('close', () => { sockets.delete(out); socket.destroy(); });
      out.on('error', () => socket.destroy());
      socket.on('close', () => out.destroy());
      await once(out, 'connect');
      socket.write('HTTP/1.1 200 Connection established\r\n\r\n');
      if (head.length) out.write(head);
      socket.pipe(out).pipe(socket);
    } catch {
      socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
    }
  });
  proxy.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  return { port: proxy.address().port, close() { proxy.close(); for (const s of sockets) s.destroy(); } };
}

/* The browser, steered over a pipe that no other program can connect to. */

async function launch() {
  const bin = findChrome();
  if (!bin) throw new UserError(409, 'Google Chrome is not installed on this computer.');
  const proxy = await startProxy();
  const proc = spawn(bin, [
    `--user-data-dir=${join(DATA, 'chrome')}`, '--remote-debugging-pipe', `--proxy-server=http://127.0.0.1:${proxy.port}`, '--proxy-bypass-list=<-loopback>',
    '--force-webrtc-ip-handling-policy=disable_non_proxied_udp', '--no-first-run', '--no-default-browser-check', '--disable-sync', '--disable-extensions', '--disable-background-mode',
    '--deny-permission-prompts', '--window-size=1200,850', ...(env.CHROME_ARGS?.split(' ') ?? []), 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  const [,,, input, output] = proc.stdio;
  const calls = new Map();
  const tabs = new Map(); // target -> session, oldest first
  const it = { alive: true, dialog: null };
  let next = 1;

  it.send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    if (!it.alive) return reject(new Error('Chrome was closed.'));
    const id = next++;
    const timer = setTimeout(() => { calls.delete(id); reject(new Error('Chrome did not answer.')); }, 20_000);
    calls.set(id, { resolve, reject, timer });
    input.write(`${JSON.stringify({ id, method, params, sessionId })}\0`);
  });
  it.tab = (method, params) => {
    const session = [...tabs.values()].at(-1);
    return session ? it.send(method, params, session) : Promise.reject(new Error('Chrome has no open page.'));
  };
  it.session = () => [...tabs.values()].at(-1);
  const end = () => {
    if (!it.alive) return;
    it.alive = false;
    proxy.close();
    for (const { reject, timer } of calls.values()) { clearTimeout(timer); reject(new Error('Chrome was closed.')); }
    calls.clear();
  };
  it.close = async () => {
    if (!it.alive) return;
    const gone = once(proc, 'exit');
    it.send('Browser.close').catch(() => {});
    if (await Promise.race([gone.then(() => false), sleep(3000, true)])) proc.kill();
    end();
  };
  it.kill = () => proc.kill();

  const quiet = (promise) => promise.catch(() => {}); // the tab may be gone already
  function heard({ id, result, error, method, params, sessionId }) {
    if (id) {
      const call = calls.get(id);
      calls.delete(id);
      clearTimeout(call?.timer);
      if (error) call?.reject(new Error(error.message)); else call?.resolve(result);
    } else if (method === 'Target.attachedToTarget' && params.targetInfo.type === 'page') {
      tabs.set(params.targetInfo.targetId, params.sessionId);
      quiet(it.send('Page.enable', {}, params.sessionId));
    } else if (method === 'Target.detachedFromTarget') {
      for (const [target, session] of tabs) if (session === params.sessionId) tabs.delete(target);
    } else if (method === 'Page.javascriptDialogOpening') {
      it.dialog = params.message.slice(0, 500);
      quiet(it.send('Page.handleJavaScriptDialog', { accept: params.type === 'beforeunload' }, sessionId));
    }
  }
  let rest = [];
  output.on('data', (chunk) => {
    for (let at; (at = chunk.indexOf(0)) !== -1; chunk = chunk.subarray(at + 1)) {
      const message = Buffer.concat([...rest, chunk.subarray(0, at)]).toString();
      rest = [];
      heard(JSON.parse(message));
    }
    if (chunk.length) rest.push(chunk);
  });
  input.on('error', end);
  output.on('error', end);
  proc.on('error', end);
  proc.on('exit', end);

  try {
    await it.send('Browser.setDownloadBehavior', { behavior: 'deny' });
    await it.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
    for (let i = 0; i < 50 && !tabs.size; i++) await sleep(100);
    if (!tabs.size) throw new Error('no page');
  } catch (e) {
    proc.kill();
    end();
    throw new UserError(502, `Chrome could not be started. Close the Titanium window of Chrome if one is open, then try again. (${e.message})`);
  }
  return it;
}

/* These two run inside the page, in a world of their own that the page's scripts cannot change. */

function snapshot(limit) {
  const items = globalThis.items = [];
  const labels = {};
  const clean = (s) => (s ?? '').replace(/\s+/g, ' ').trim();
  const ROLES = /^(button|link|checkbox|radio|tab|menuitem|option|combobox|textbox|searchbox|switch)$/;
  const BLOCK = /^(P|DIV|LI|TR|H[1-6]|SECTION|ARTICLE|HEADER|FOOTER|MAIN|NAV|FORM|UL|OL|TABLE|BR|PRE|BLOCKQUOTE|DT|DD|FIELDSET|DETAILS)$/;
  let out = '';
  const walk = (node) => {
    if (out.length > limit) return;
    if (node.nodeType === 3) { out += node.data.replace(/\s+/g, ' '); return; }
    if (node.nodeType !== 1 || /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|SVG|HEAD)$/i.test(node.tagName)) return;
    if (!node.checkVisibility({ opacityProperty: true, visibilityProperty: true }) && getComputedStyle(node).display !== 'contents') return;
    const tag = node.tagName;
    const kind = tag === 'A' && node.href ? 'link' : tag === 'BUTTON' || tag === 'SUMMARY' ? 'button' : tag === 'TEXTAREA' || node.isContentEditable ? 'field' : tag === 'SELECT' ? 'choice'
      : tag === 'INPUT' ? ({ submit: 'button', button: 'button', reset: 'button', image: 'button', checkbox: 'checkbox', radio: 'radio', hidden: '', file: '' }[node.type] ?? 'field') : ROLES.exec(node.getAttribute('role'))?.[0];
    if (kind) {
      const secret = node.type === 'password';
      const name = clean(node.getAttribute('aria-label') || node.labels?.[0]?.innerText || (/^(field|choice|checkbox|radio)$/.test(kind) ? '' : node.innerText || node.value) || node.placeholder || node.querySelector?.('img')?.alt || node.title || node.name).slice(0, 120);
      const more = kind === 'choice' ? ` = "${clean(node.selectedOptions[0]?.text)}", options: ${[...node.options].slice(0, 25).map((o) => clean(o.text)).join(' | ')}` : kind === 'field' && node.value && !secret ? ` = "${clean(node.value).slice(0, 80)}"` : node.checked ? ' (on)' : '';
      items.push(node);
      labels[items.length] = `${kind} “${name || 'without a name'}”`;
      out += ` [${items.length} ${kind}: ${name}${more}] `;
      return;
    }
    const block = BLOCK.test(tag);
    if (block) out += /^H[1-6]$/.test(tag) ? '\n# ' : '\n';
    for (const child of (node.shadowRoot ?? node).childNodes) walk(child);
    if (block) out += '\n';
  };
  if (document.body) walk(document.body);
  return { url: location.href, title: document.title.slice(0, 200), text: out.replace(/ +/g, ' ').replace(/ ?\n[ \n]*/g, '\n').trim(), labels };
}

function prepare(number, text) {
  const node = globalThis.items?.[number - 1];
  if (!node?.isConnected) return { problem: 'That number is not on the page any more. Read the page again.' };
  if (text !== null) {
    if (node.type === 'password' || /\b(cc-|one-time-code)/.test(node.autocomplete)) return { problem: 'Passwords, codes and card numbers must be typed by the person.' };
    if (node.tagName === 'SELECT') {
      const option = [...node.options].find((o) => o.text.trim().toLowerCase() === text.trim().toLowerCase());
      if (!option) return { problem: 'That is not one of the options.' };
      node.value = option.value;
      for (const type of ['input', 'change']) node.dispatchEvent(new Event(type, { bubbles: true }));
      return { done: true };
    }
    if (!node.isContentEditable && !('selectionStart' in node)) return { problem: 'That is not a field to type in.' };
  }
  node.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  const box = [...node.getClientRects()].find((r) => r.width && r.height);
  if (!box) return { problem: 'That cannot be clicked now.' };
  const x = Math.min(Math.max(box.x + box.width / 2, 1), innerWidth - 1);
  const y = Math.min(Math.max(box.y + box.height / 2, 1), innerHeight - 1);
  let hit = document.elementFromPoint(x, y);
  while (hit?.shadowRoot?.elementFromPoint(x, y) && hit.shadowRoot.elementFromPoint(x, y) !== hit) hit = hit.shadowRoot.elementFromPoint(x, y);
  if (hit && !node.contains(hit) && !hit.contains(node) && ![...(node.labels ?? [])].some((l) => l.contains(hit))) return { problem: 'Something covers it, perhaps a message that must be closed first.' };
  if (text !== null) {
    node.focus();
    if (node.select) node.select(); else getSelection().selectAllChildren(node);
  }
  return { x, y };
}

/* What the model can do */

let browser;
let idle;
let page = { id: 0, text: '', world: 0, session: '' }; // the last page the model saw; its numbers belong to it
const run = async (code, args, world) => {
  const { result, exceptionDetails } = await browser.tab('Runtime.callFunctionOn', { functionDeclaration: String(code), arguments: args.map((value) => ({ value })), executionContextId: world, returnByValue: true });
  if (exceptionDetails) throw new Error('The page could not be read.');
  return result.value;
};

async function look() {
  let seen;
  const until = Date.now() + 12_000;
  for (await sleep(400); ; await sleep(300)) { // a page that is changing has no world to run in for a moment
    try {
      const { result } = await browser.tab('Runtime.evaluate', { expression: 'document.readyState', returnByValue: true });
      if (result.value !== 'complete' && Date.now() < until) continue;
      const { frameTree } = await browser.tab('Page.getFrameTree');
      const { executionContextId: world } = await browser.tab('Page.createIsolatedWorld', { frameId: frameTree.frame.id });
      seen = { world, session: browser.session(), ...await run(snapshot, [60_000], world) };
      break;
    } catch (e) {
      if (Date.now() > until || !browser.alive) throw e;
    }
  }
  page = { id: page.id + 1, ...seen };
  return show(1);
}

function show(part) {
  const parts = Math.max(1, Math.ceil(page.text.length / PART));
  if (!Number.isInteger(part) || part < 1 || part > parts) throw new UserError(400, `The page has ${parts} ${parts === 1 ? 'part' : 'parts'}.`);
  const said = browser.dialog ? `The page showed a message: ${browser.dialog}\n` : '';
  browser.dialog = null;
  return {
    page: page.id, url: page.url, title: page.title, labels: page.labels,
    text: `${said}${page.title}\n${page.url}\n${parts > 1 ? `Part ${part} of ${parts}\n` : ''}\n${page.text.slice((part - 1) * PART, part * PART) || 'The page is empty.'}`,
  };
}

// Refuses numbers from an older page, so the model cannot click something it has not seen.
async function aim({ number, page: from }, text = null) {
  if (from !== page.id || page.session !== browser.session()) throw new UserError(409, 'The page has changed. Read it again.');
  const spot = await run(prepare, [Number(number), text], page.world);
  if (spot.problem) throw new UserError(409, spot.problem);
  return spot;
}
async function press({ x, y }) {
  for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await browser.tab('Input.dispatchMouseEvent', { type, x, y, ...(type !== 'mouseMoved' && { button: 'left', clickCount: 1 }) });
}

const told = (did, seen) => ({ ...seen, text: `${did}\n${seen.text}` });
const ACTIONS = {
  async chrome_open({ url }) {
    const address = URL.parse(url) ?? URL.parse(`https://${url}`);
    if (typeof url !== 'string' || !/^https?:$/.test(address?.protocol)) throw new UserError(400, 'Give an address starting with https://.');
    const { errorText } = await browser.tab('Page.navigate', { url: address.href });
    if (errorText && errorText !== 'net::ERR_ABORTED') throw new UserError(502, `The page did not open: ${errorText}`);
    return look();
  },
  async chrome_read({ part = 1 }) { return part === 1 || !page.id ? look() : show(part); },
  async chrome_click(args) {
    const spot = await aim(args);
    const did = `Clicked ${page.labels[args.number]}.`; // stays in the model's memory after the page is dropped
    await press(spot);
    return told(did, await look());
  },
  async chrome_type({ text, enter, ...args }) {
    if (typeof text !== 'string') throw new UserError(400, 'The text is missing.');
    const spot = await aim(args, text);
    const did = `Typed “${text.slice(0, 80)}” in ${page.labels[args.number]}${enter ? ' and pressed Enter' : ''}.`;
    if (!spot.done) {
      await browser.tab('Input.insertText', { text });
      if (enter) for (const type of ['keyDown', 'keyUp']) await browser.tab('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, ...(type === 'keyDown' && { text: '\r' }) });
    }
    return told(did, await look());
  },
  async chrome_back() {
    const { currentIndex, entries } = await browser.tab('Page.getNavigationHistory');
    if (currentIndex < 1) throw new UserError(409, 'There is no earlier page.');
    await browser.tab('Page.navigateToHistoryEntry', { entryId: entries[currentIndex - 1].id });
    return look();
  },
};

export const chromeStatus = () => ({ on: !!setting('chrome'), found: !!findChrome(), running: !!browser?.alive });

let turn = Promise.resolve(); // one step at a time
export function useChrome({ name, args }) {
  if (!setting('chrome')) throw new UserError(403, 'Chrome is turned off for models on this computer. Turn it on there, under Settings, Computers.');
  if (!Object.hasOwn(ACTIONS, name)) throw new UserError(400, 'Unknown action.');
  const mine = turn.then(async () => {
    clearTimeout(idle);
    if (!browser?.alive) {
      browser = await launch();
      page = { id: page.id + 1, text: '' };
    }
    if (!setting('chrome')) return closeChrome().then(() => { throw new UserError(403, 'Chrome was turned off.'); });
    try {
      return await ACTIONS[name](args && typeof args === 'object' ? args : {});
    } catch (e) {
      throw e instanceof UserError ? e : new UserError(502, e.message);
    } finally {
      idle = setTimeout(closeChrome, IDLE).unref();
    }
  });
  turn = mine.catch(() => {});
  return mine;
}

export async function closeChrome() {
  clearTimeout(idle);
  await browser?.close();
}
process.on('exit', () => { if (browser?.alive) browser.kill(); });
