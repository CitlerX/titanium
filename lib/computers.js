import { createHash, randomBytes, randomInt } from 'node:crypto';
import { connect, constants } from 'node:http2';
import { pipeline } from 'node:stream/promises';
import { signIn } from './auth.js';
import { all, get, run } from './db.js';
import { UserError } from './errors.js';
import { WINDOW, keepAlive, passHeaders } from './link.js';

// The hub's side: other computers connect to this one, and each account reaches only its own through it.
const sha = (s) => createHash('sha256').update(s).digest('hex');
const LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no I, O, 0 or 1, which look alike
const MINUTES = 10;
const MOST = 10; // computers per account
const codes = new Map(); // account -> { code, until }
const online = new Map(); // computer -> its HTTP/2 session
const wrong = { open: { count: 0, until: 0 }, own: { count: 0, until: 0 } }; // strangers are counted apart, so they cannot block the owner's own devices

export const listComputers = (user) => all('SELECT id, name FROM computers WHERE user_id = ? ORDER BY id', user.id)
  .map(({ id, name }) => ({ id, name, online: online.has(id) }));

function own(id, user) {
  const computer = get('SELECT id, name FROM computers WHERE id = ? AND user_id = ?', Number(id) || 0, user.id);
  if (!computer) throw new UserError(404, 'That computer does not exist.');
  return computer;
}

function checkRoom(userId) {
  if (get('SELECT count(*) AS n FROM computers WHERE user_id = ?', userId).n >= MOST) {
    throw new UserError(409, `An account can have at most ${MOST} computers. Remove one first.`);
  }
}

export function createCode(user) {
  checkRoom(user.id);
  const code = Array.from({ length: 8 }, () => LETTERS[randomInt(LETTERS.length)]).join('');
  codes.set(user.id, { code, until: Date.now() + MINUTES * 60_000 });
  return { code: `${code.slice(0, 4)}-${code.slice(4)}`, minutes: MINUTES };
}

// Nothing here waits, so parallel guesses are all counted and a code works only once.
export function addComputer({ code, name, old }, open = false) {
  const now = Date.now();
  const tries = wrong[open ? 'open' : 'own'];
  if (tries.until < now) Object.assign(tries, { count: 0, until: now + 60_000 });
  // 200 a minute leaves about 1 chance in 500 million while a code lives.
  if (tries.count >= (open ? 200 : 20)) throw new UserError(429, 'Too many wrong codes. Wait a minute, then try again.');
  const typed = typeof code === 'string' ? code.replace(/[\s-]/g, '').toUpperCase() : '';
  const [userId] = [...codes].find(([, c]) => c.code === typed && c.until > now) ?? [];
  if (!userId) {
    tries.count++;
    throw new UserError(400, 'That code is wrong or too old. Get a new one.');
  }
  const added = register(userId, name, old);
  codes.delete(userId);
  return added;
}

// `old`: what this computer got the last time, so it keeps its place in the list.
function register(userId, name, old) {
  name = typeof name === 'string' ? name.trim() : '';
  if (!name || name.length > 80) throw new UserError(400, 'Enter a name with at most 80 characters.');
  const known = typeof old === 'string' && get('SELECT id FROM computers WHERE token = ? AND user_id = ?', sha(old), userId);
  if (!known) checkRoom(userId);
  const token = randomBytes(32).toString('base64url');
  if (known) {
    run('UPDATE computers SET name = ?, token = ? WHERE id = ?', name, sha(token), known.id);
    return { token, id: known.id };
  }
  const { lastInsertRowid } = run('INSERT INTO computers (user_id, name, token) VALUES (?, ?, ?)', userId, name, sha(token));
  return { token, id: Number(lastInsertRowid) };
}

// Signing in with the account itself, in place of a code. Counts as a sign-in, with the same limit on guessing.
export async function addComputerAs({ email, password, name, old }, open) {
  const userId = await signIn({ email, password }, open);
  return { ...register(userId, name, old), user: get('SELECT name, email FROM users WHERE id = ?', userId) };
}

export function removeComputer(id, user) {
  const computer = own(id, user);
  run('DELETE FROM computers WHERE id = ?', computer.id);
  online.get(computer.id)?.destroy();
}

// After a new password, in case someone else had asked for the code.
export const dropCode = (userId) => codes.delete(userId);

// After an account is deleted. Its id may be given to the next account, so its code must go too.
export function forgetAccount(userId) {
  codes.delete(userId);
  for (const [id, session] of online) if (!get('SELECT 1 FROM computers WHERE id = ?', id)) session.destroy();
}

// Takes over the socket of a computer that connects. The computer then answers requests, although it made the connection.
export function acceptComputer(req, socket, head) {
  const token = /^Bearer (\S+)$/i.exec(req.headers.authorization ?? '')?.[1] ?? '';
  const computer = get('SELECT id FROM computers WHERE token = ?', sha(token));
  if (!computer) throw new UserError(401, 'Unknown computer.');
  socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: titanium\r\n\r\n');
  socket.on('end', () => socket.destroy()); // sockets of an http server stay half open otherwise, and the computer would look online
  if (head.length) socket.unshift(head);
  const session = connect('http://titanium', { createConnection: () => socket, settings: { enablePush: false, initialWindowSize: WINDOW } });
  session.once('connect', () => session.setLocalWindowSize(WINDOW));
  session.on('error', () => {}); // 'close' follows
  session.on('close', () => { if (online.get(computer.id) === session) online.delete(computer.id); });
  keepAlive(session);
  const older = online.get(computer.id);
  online.set(computer.id, session);
  older?.destroy();
}

export async function forward(req, res, user, id, path) {
  const computer = own(id, user);
  const session = online.get(computer.id);
  const offline = () => new UserError(503, `${computer.name} is not connected. Turn it on and start Titanium there.`);
  if (!session || session.closed || session.destroyed) throw offline();
  // Only these headers: the cookie belongs to the hub.
  const headers = { ':method': req.method, ':path': path };
  for (const name of ['content-type', 'content-length', 'range']) if (req.headers[name]) headers[name] = req.headers[name];
  const stream = session.request(headers, { endStream: false });
  stream.on('error', () => {}); // 'close' follows
  res.on('close', () => stream.close(constants.NGHTTP2_CANCEL));
  // Not a pipeline: that would cut the browser off when the computer answers before it has read everything.
  req.pipe(stream);
  stream.on('close', () => { req.unpipe(stream); req.resume(); });
  const answer = await new Promise((resolve, reject) => {
    stream.once('response', resolve);
    stream.once('close', () => reject(session.destroyed ? offline() : new UserError(502, `${computer.name} did not answer.`)));
  });
  res.writeHead(answer[':status'], passHeaders(answer));
  res.flushHeaders();
  // A lost connection also ends the stream, so half an answer must not reach the browser as a whole one.
  const whole = await pipeline(stream, res, { end: false }).then(() => !stream.rstCode && !session.destroyed, () => false);
  if (whole) res.end();
  else res.destroy();
}
