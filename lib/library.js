import { partOf } from './cards.js';
import { all, db, get, listMade, saveSetting, setting } from './db.js';
import { UserError } from './errors.js';

// Your library: the pictures, videos and pages that models made. The table fills itself when an answer is saved, see lib/db.js.
const KINDS = ['', 'picture', 'video', 'page'];
const MOST = 24;

// Answers from before the table was there are looked through from the newest to the oldest. `libraryLeft` is the newest that is still to do.
const left = () => setting('libraryLeft') ?? get('SELECT max(id) AS id FROM messages').id ?? 0;

// A piece takes 20 ms, or as long as one big video, so the server goes on answering in between.
export function startLibrary() {
  if (!db.isOpen) return;
  const end = performance.now() + 20;
  let id = left();
  let wait = 20;
  try {
    db.exec('BEGIN IMMEDIATE');
    while (id && performance.now() < end) {
      id = get(`SELECT id FROM messages WHERE id <= ? AND role = 'assistant' ORDER BY id DESC LIMIT 1`, id)?.id ?? 0;
      if (id) db.prepare(listMade('?1')).run(id--);
    }
    saveSetting('libraryLeft', id);
    db.exec('COMMIT');
  } catch (e) {
    if (db.isTransaction) db.exec('ROLLBACK');
    console.error(e);
    wait = 60_000;
  }
  if (id || wait > 20) setTimeout(startLibrary, wait).unref();
}

// `before`: the `next` of the list before this one. Only small tables and the start of messages are read, never a picture or a video.
export function listLibrary(userId, kind, before) {
  const [, id, n] = /^(\d+)-(\d+)$/.exec(before) ?? [];
  if (!KINDS.includes(kind) || (before && !id)) throw new UserError(400, 'That list does not exist.');
  // CROSS JOIN keeps this order, so that it can stop after the newest ones.
  const items = all(`
    SELECT message_id AS id, n, kind, library.title, time, chats.id AS chat, chats.title AS chatTitle,
      (SELECT substr(content, 1, 300) FROM messages AS q WHERE q.chat_id = chats.id AND q.role = 'user' AND q.id < message_id ORDER BY q.id DESC LIMIT 1) AS prompt
    FROM library CROSS JOIN messages ON messages.id = message_id CROSS JOIN chats ON chats.id = messages.chat_id
    WHERE user_id = ? AND ? IN ('', kind) AND (message_id, n) < (?, ?) ORDER BY message_id DESC, n DESC LIMIT ?`,
  userId, kind, id ? Number(id) : Number.MAX_SAFE_INTEGER, Number(n ?? 0), MOST + 1);
  const filling = left() > 0;
  const more = items.length > MOST;
  const last = items.slice(0, MOST).at(-1);
  return { items: items.slice(0, MOST), next: more || filling ? (last ? `${last.id}-${last.n}` : before) : null, filling };
}

// `n` counts the pictures and videos of an answer first, then its cards.
export function sendMade(req, res, userId, id, n) {
  const made = get(`
    SELECT kind, iif(kind = 'page', cards -> (n - json_array_length(images)), images ->> n) AS data
    FROM library JOIN messages ON messages.id = message_id JOIN chats ON chats.id = chat_id
    WHERE message_id = ? AND n = ? AND user_id = ?`, Number(id) || 0, Number(n) || 0, userId);
  if (!made?.data) throw new UserError(404, 'This is no longer in your library. Its chat was deleted.');
  if (made.kind === 'page') return res.writeHead(200, { 'content-type': 'application/json' }).end(made.data); // never as a page of its own on this address
  const [type, end] = made.kind === 'video' ? ['video/webm', 'webm'] : made.data.startsWith('/9j/') ? ['image/jpeg', 'jpg'] : ['image/png', 'png'];
  const bytes = Buffer.from(made.data, 'base64');
  const { status, start, end: last, headers } = partOf(req, bytes.length);
  res.writeHead(status, {
    'content-type': type,
    'content-disposition': `attachment; filename="titanium-${Number(id)}.${end}"`, // only when opened by itself
    'cache-control': 'private, max-age=86400',
    vary: 'cookie', // another person may sign in with the same browser
    ...headers,
  }).end(bytes.subarray(start, last + 1));
}
