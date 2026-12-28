import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { constants, performServerHandshake } from 'node:http2';
import { request as httpsRequest } from 'node:https';
import { hostname } from 'node:os';
import { pipeline } from 'node:stream';
import { userById } from './auth.js';
import { get, run } from './db.js';
import { UserError } from './errors.js';

// This computer's side of a shared link: it connects out to the hub and answers the requests that come back.
const HEADER = 'x-titanium-link';
const secret = randomBytes(32).toString('hex'); // marks requests that this process passes to its own server
const digest = (s) => createHash('sha256').update(s).digest();

// The hub belongs to someone else, so it gets only what chatting and choosing models needs.
const ALLOWED = new Set([
  ...['state', 'chats', 'chats/search', 'chat', 'projects', 'project', 'library', 'library/item', 'export', 'usage', 'search', 'variants', 'chrome', 'plugins'].map((p) => `GET /api/${p}`),
  ...['chat', 'chat/archive', 'chat/project', 'tool', 'chrome', 'params', 'hear', 'preload', 'unload', 'models', 'models/pause', 'models/resume'].map((p) => `POST /api/${p}`),
  ...['chat', 'chats', 'models'].map((p) => `DELETE /api/${p}`),
]);

const saved = () => get('SELECT address, token, user_id FROM link');

export const viaLink = (req) => req.headers[HEADER] !== undefined;

// The local account a request from the link acts as.
export function linkedUser(req, route) {
  const user = timingSafeEqual(digest(req.headers[HEADER]), digest(secret)) && userById(saved()?.user_id ?? 0);
  if (!user || !ALLOWED.has(route)) throw new UserError(403, 'That is not possible through a shared link. Do it on the computer itself.');
  return user;
}

const TYPES = ['application/json', 'application/x-ndjson', 'application/octet-stream', 'image/jpeg', 'image/png', 'video/webm'];

// What an answer may carry to the browser. Pages and cookies from a computer must not work on the hub's address.
export function passHeaders(headers) {
  const type = headers['content-type']?.split(';')[0].trim().toLowerCase();
  const passed = { 'content-type': TYPES.includes(type) ? type : 'application/octet-stream' };
  for (const name of ['content-disposition', 'x-chat-id', 'content-length', 'content-range', 'accept-ranges', 'cache-control', 'vary']) if (headers[name]) passed[name] = headers[name];
  return passed;
}

export const WINDOW = 1 << 20; // bytes on the way at a time. The usual 64 KB makes a video take half a minute between two homes.

// Keeps proxies on the way from closing a quiet connection, and notices when the other end is gone.
export function keepAlive(session) {
  let waiting = false;
  const timer = setInterval(() => {
    if (waiting || session.closed) return session.destroy();
    waiting = true;
    session.ping(() => { waiting = false; });
  }, 25_000).unref();
  session.on('close', () => clearInterval(timer));
}

let port; // of this computer's own server
let status = { state: 'off', error: null };
let wait = 1000;
let quit = () => {}; // ends the connection, or the wait for the next one

function answer(stream, code, message) {
  if (stream.destroyed || stream.headersSent) return stream.close(constants.NGHTTP2_INTERNAL_ERROR);
  stream.respond({ ':status': code, 'content-type': 'application/json' });
  stream.end(JSON.stringify({ error: { message } }));
}

function serve(stream, headers) {
  stream.on('error', () => {}); // 'close' follows
  const { ':method': method, ':path': path } = headers;
  if (!['GET', 'POST', 'DELETE'].includes(method)) return answer(stream, 403, 'That is not possible through a shared link.');
  let local;
  try {
    // The hub's content-length is not used: a false one could hide a second request in the body. Node sends chunks instead.
    local = httpRequest({
      host: '127.0.0.1', port, method, path, agent: false,
      headers: { [HEADER]: secret, ...(headers['content-type'] && { 'content-type': headers['content-type'] }), ...(headers.range && { range: headers.range }) },
    });
  } catch {
    return answer(stream, 400, 'The request is not valid.');
  }
  local.on('error', () => answer(stream, 502, 'The computer could not answer.'));
  local.on('response', (res) => {
    if (stream.destroyed) return res.destroy();
    stream.respond({ ':status': res.statusCode, ...passHeaders(res.headers) });
    pipeline(res, stream, () => {});
  });
  stream.on('close', () => local.destroy());
  if (method === 'POST') {
    stream.pipe(local, { end: false });
    stream.on('end', () => { if (stream.rstCode) local.destroy(); else local.end(); }); // a body that was cut off also ends
  } else {
    stream.resume();
    local.end();
  }
}

function connect() {
  quit();
  const { address, token } = saved();
  let done = false;
  let session;
  let since = Infinity;
  const again = (error) => {
    if (done) return;
    quit();
    if (Date.now() - since > 30_000) wait = 1000; // not after a short one: two computers with one token would push each other out nonstop
    status = { state: 'connecting', error };
    const next = setTimeout(connect, wait).unref();
    quit = () => clearTimeout(next);
    wait = Math.min(wait * 2, 30_000);
  };
  const req = (address.startsWith('https:') ? httpsRequest : httpRequest)(`${address}/api/link`, {
    agent: false, headers: { connection: 'Upgrade', upgrade: 'titanium', authorization: `Bearer ${token}` },
  });
  const limit = setTimeout(() => again('The shared link does not answer.'), 20_000).unref();
  quit = () => {
    done = true;
    clearTimeout(limit);
    session?.destroy();
    req.destroy();
  };
  req.on('error', (e) => again(`The shared link cannot be reached. ${e.message}`));
  req.on('response', (res) => {
    res.on('error', () => {});
    res.resume();
    if (res.statusCode !== 401) return again(`The shared link answered ${res.statusCode}.`);
    if (done) return;
    quit();
    status = { state: 'refused', error: 'The shared link no longer knows this computer. Connect again with a new code.' };
  });
  req.on('upgrade', (res, socket, head) => {
    socket.on('error', () => {});
    if (done) return socket.destroy();
    clearTimeout(limit);
    if (head.length) socket.unshift(head);
    // Not createServer().emit('connection'): that turns away TLS sockets that did not agree on h2 beforehand.
    session = performServerHandshake(socket, { settings: { maxConcurrentStreams: 20, initialWindowSize: WINDOW } });
    session.setLocalWindowSize(WINDOW);
    session.on('error', () => {}); // 'close' follows
    session.on('close', () => again(Date.now() - since > 30_000 ? 'The connection was lost.' : 'The connection was lost right away. If this folder was copied from another computer, both use the same connection. Disconnect here, then connect again.'));
    session.on('stream', serve);
    keepAlive(session);
    since = Date.now();
    status = { state: 'on', error: null };
  });
  req.end();
}

function start() {
  wait = 1000;
  status = { state: 'connecting', error: null };
  connect();
}

export function startLink(ownPort) {
  port = ownPort;
  if (saved()) start();
}

export const linkStatus = () => ({ state: status.state, address: saved()?.address ?? null, error: status.error });

// The address may be anybody's server, so a huge answer must not fill the memory.
async function smallJson(res) {
  let text = '';
  for await (const chunk of res.body ?? []) {
    text += Buffer.from(chunk).toString();
    if (text.length > 10_000) return null; // leaving the loop also cancels the download
  }
  try { return JSON.parse(text); } catch { return null; }
}

// With an email and password it signs in at the shared link, otherwise it uses a code. Without `user`, `makeUser` makes the account here once the link has accepted.
export async function linkTo({ address, code, email, password }, user, makeUser) {
  const url = URL.parse(typeof address === 'string' ? address.trim() : '');
  if (url?.protocol !== 'https:' && !(url?.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname))) {
    throw new UserError(400, 'Enter the address of the shared link. It starts with https://.');
  }
  if (email !== undefined ? typeof email !== 'string' || !email.trim() || typeof password !== 'string' || !password : typeof code !== 'string' || !code.trim()) throw new UserError(400, email !== undefined ? 'Enter your email and password.' : 'Enter the code from the shared link.');
  const before = saved();
  let res;
  let body;
  try {
    res = await fetch(`${url.origin}/api/link`, {
      method: 'POST', body: JSON.stringify({ ...(email !== undefined ? { email, password } : { code }), name: hostname().slice(0, 80), ...(before?.address === url.origin && { old: before.token }) }), redirect: 'manual', signal: AbortSignal.timeout(20_000),
    });
    body = await smallJson(res);
  } catch {
    throw new UserError(502, 'The shared link does not answer. Check the address.');
  }
  // Never 401 or the like, which would mean something else to this computer's own page.
  if (!res.ok) throw new UserError(res.status === 429 ? 429 : 400, String(body?.error?.message ?? 'There is no Titanium at that address.').slice(0, 300));
  if (!/^[\w-]{20,200}$/.test(body?.token)) throw new UserError(400, 'There is no Titanium at that address.');
  const userId = user?.id ?? await makeUser({ name: String(body.user?.name ?? email), email, password });
  run('INSERT OR REPLACE INTO link VALUES (1, ?, ?, ?)', url.origin, body.token, userId);
  start();
  return userId;
}

// The shared link this account's computer is connected to, if any.
export const linkOf = (userId) => { const link = saved(); return link?.user_id === userId ? link.address : null; };

export function unlink() {
  run('DELETE FROM link');
  quit();
  status = { state: 'off', error: null };
}

// After an account is deleted; the link goes with it.
export const checkLink = () => { if (!saved()) unlink(); };
