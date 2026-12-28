import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { get, run } from './db.js';
import { UserError } from './errors.js';

const derive = promisify(scrypt);
const sha = (s) => createHash('sha256').update(s).digest('hex');
const SESSION_SECONDS = 30 * 24 * 3600;
const FIELDS = 'users.id, users.name, users.email, users.role, users.params, users.here, users.api_key IS NOT NULL AS has_key';

async function hash(password, salt = randomBytes(16)) {
  return `${salt.toString('hex')}:${(await derive(password, salt, 64)).toString('hex')}`;
}
async function matches(password, stored) {
  const again = await hash(password, Buffer.from(stored.split(':')[0], 'hex'));
  return timingSafeEqual(Buffer.from(again), Buffer.from(stored));
}
// Checked when the email is unknown, so both failures take equally long.
const decoy = await hash(randomBytes(16).toString('hex'));

const text = (v) => (typeof v === 'string' ? v.trim() : '');

function checkName(name) {
  name = text(name);
  if (!name || name.length > 80) throw new UserError(400, 'Enter a name with at most 80 characters.');
  return name;
}
function checkPassword(password) {
  if (typeof password !== 'string' || password.length < 8) throw new UserError(400, 'Use a password with at least 8 characters.');
  if (password.length > 1000) throw new UserError(400, 'Use a password with at most 1000 characters.');
}

export async function signUp({ name, email, password }, here = true) {
  name = checkName(name);
  email = text(email).toLowerCase();
  if (!/^\S+@\S+$/.test(email) || email.length > 200) throw new UserError(400, 'Enter a valid email address.');
  checkPassword(password);
  const hashed = await hash(password);
  try {
    return run(
      `INSERT INTO users (name, email, password, here, role)
       SELECT ?, ?, ?, ?, CASE WHEN EXISTS (SELECT 1 FROM users) THEN 'user' ELSE 'admin' END`,
      name, email, hashed, here ? 1 : 0).lastInsertRowid;
  } catch (e) {
    if (/UNIQUE/.test(e.message)) throw new UserError(409, 'An account with this email already exists. Sign in instead.');
    throw e;
  }
}

const failures = new Map(); // who and where -> { count, until }, oldest first
let checking = 0; // password checks for strangers that are running now

// `open` is true for requests from the public internet. They are counted apart from the owner's own devices,
// so a stranger who guesses at an email cannot lock its owner out at home or over Tailscale.
export async function signIn({ email, password }, open = false) {
  email = text(email).toLowerCase().slice(0, 200);
  const key = `${open ? 'open' : 'own'} ${email}`;
  const failed = failures.get(key);
  const count = failed?.until > Date.now() ? failed.count : 0;
  if (count >= 10) throw new UserError(429, `Too many attempts. Wait ${open ? '15 minutes' : 'a minute'}, then try again.`);
  // Each check keeps a processor core busy, so strangers get only a few at a time.
  if (open && checking >= 4) throw new UserError(429, 'Titanium is busy. Try again in a moment.');
  const user = get('SELECT id, password FROM users WHERE email = ?', email);
  // Counted before the slow check, so parallel guesses are counted too.
  failures.delete(key);
  failures.set(key, { count: count + 1, until: Date.now() + (open ? 15 : 1) * 60_000 });
  if (failures.size > 100_000) failures.delete(failures.keys().next().value);
  if (open) checking++;
  try {
    const ok = await matches(String(password).slice(0, 1000), user?.password ?? decoy);
    if (!user || !ok) throw new UserError(401, 'Email or password is wrong.');
  } finally {
    if (open) checking--;
  }
  failures.delete(key);
  return user.id;
}

const cookie = (value, age) => `titanium=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${age}`; // main.js adds Secure on https
const sessionToken = (req) => /(?:^|; )titanium=([\w-]+)/.exec(req.headers.cookie ?? '')?.[1];

export function startSession(res, userId) {
  const token = randomBytes(32).toString('base64url');
  run('DELETE FROM sessions WHERE expires < ?', Date.now());
  run('INSERT INTO sessions VALUES (?, ?, ?)', sha(token), userId, Date.now() + SESSION_SECONDS * 1000);
  res.setHeader('set-cookie', cookie(token, SESSION_SECONDS));
}
export function endSession(req, res) {
  run('DELETE FROM sessions WHERE token = ?', sha(sessionToken(req) ?? ''));
  res.setHeader('set-cookie', cookie('', 0));
}
export const sessionUser = (req) =>
  get(`SELECT ${FIELDS} FROM sessions JOIN users ON users.id = user_id WHERE token = ? AND expires > ?`,
    sha(sessionToken(req) ?? ''), Date.now());

export const userById = (id) => get(`SELECT ${FIELDS} FROM users WHERE id = ?`, id);

export const rename = (userId, name) => run('UPDATE users SET name = ? WHERE id = ?', checkName(name), userId);

// Signs out every other browser and ends the API key, in case the old password had leaked.
export async function changePassword(req, user, { current, password }) {
  checkPassword(password);
  await signIn({ email: user.email, password: current }, req.open).catch((e) => {
    // 401 would tell the browser that its session has ended.
    throw e.status === 401 ? new UserError(400, 'Your current password is wrong.') : e;
  });
  run('UPDATE users SET password = ?, api_key = NULL WHERE id = ?', await hash(password), user.id);
  run('DELETE FROM sessions WHERE user_id = ? AND token <> ?', user.id, sha(sessionToken(req) ?? ''));
}

// For someone who forgot theirs; the admin sets it.
export async function resetPassword(userId, password) {
  checkPassword(password);
  run('UPDATE users SET password = ?, api_key = NULL WHERE id = ?', await hash(password), userId);
  run('DELETE FROM sessions WHERE user_id = ?', userId);
}

export function createApiKey(userId) {
  const key = `ti-${randomBytes(24).toString('base64url')}`;
  run('UPDATE users SET api_key = ? WHERE id = ?', sha(key), userId);
  return key;
}
export const apiKeyUser = (req) =>
  get(`SELECT ${FIELDS} FROM users WHERE api_key = ?`, sha(/^Bearer (\S+)$/i.exec(req.headers.authorization ?? '')?.[1] ?? ''));
