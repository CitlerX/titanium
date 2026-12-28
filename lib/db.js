import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

export const DATA = process.env.TITANIUM_DATA || join(import.meta.dirname, '..', 'data');
mkdirSync(DATA, { recursive: true });

export const db = new DatabaseSync(join(DATA, 'titanium.db'));
db.exec(`
  PRAGMA busy_timeout = 5000;
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE,
    password TEXT NOT NULL, role TEXT NOT NULL, api_key TEXT UNIQUE);
  CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users ON DELETE CASCADE,
    expires INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS chats (
    id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users ON DELETE CASCADE,
    title TEXT NOT NULL, model TEXT NOT NULL, updated INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY, chat_id INTEGER NOT NULL REFERENCES chats ON DELETE CASCADE,
    role TEXT NOT NULL, content TEXT NOT NULL, reasoning TEXT NOT NULL DEFAULT '');
  CREATE INDEX IF NOT EXISTS messages_chat ON messages (chat_id);
  CREATE TABLE IF NOT EXISTS models (
    id TEXT PRIMARY KEY, repo TEXT NOT NULL, files TEXT NOT NULL, size INTEGER NOT NULL,
    status TEXT NOT NULL, error TEXT);
  CREATE TABLE IF NOT EXISTS computers (
    id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL REFERENCES users ON DELETE CASCADE,
    name TEXT NOT NULL, token TEXT NOT NULL UNIQUE);
  CREATE TABLE IF NOT EXISTS link (
    id INTEGER PRIMARY KEY CHECK (id = 1), address TEXT NOT NULL, token TEXT NOT NULL,
    user_id INTEGER NOT NULL REFERENCES users ON DELETE CASCADE);
  CREATE TABLE IF NOT EXISTS memories (
    id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users ON DELETE CASCADE, text TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS tasks (
    id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL REFERENCES users ON DELETE CASCADE,
    name TEXT NOT NULL, job TEXT NOT NULL, model TEXT NOT NULL, params TEXT NOT NULL,
    kind TEXT NOT NULL, time TEXT NOT NULL, minutes INTEGER NOT NULL,
    next INTEGER, last INTEGER, paused INTEGER NOT NULL DEFAULT 0, chat_id INTEGER);
  CREATE TABLE IF NOT EXISTS tests (
    id TEXT PRIMARY KEY, seconds REAL, speed REAL, memory INTEGER, sample TEXT, error TEXT, picked INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE IF NOT EXISTS connectors (
    id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, config TEXT NOT NULL,
    tools TEXT NOT NULL DEFAULT '[]', active INTEGER NOT NULL DEFAULT 1);
  CREATE TABLE IF NOT EXISTS projects (
    id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL REFERENCES users ON DELETE CASCADE,
    name TEXT NOT NULL, instructions TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS library (
    message_id INTEGER NOT NULL REFERENCES messages ON DELETE CASCADE, n INTEGER NOT NULL,
    kind TEXT NOT NULL, title TEXT NOT NULL, time INTEGER NOT NULL, PRIMARY KEY (message_id, n)) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value INTEGER NOT NULL);
`);
// Columns added after the first release.
for (const [table, column, type] of [
  ['users', 'params', `TEXT NOT NULL DEFAULT '{}'`],
  ['users', 'here', 'INTEGER NOT NULL DEFAULT 1'], // may use this computer, not only their own
  ['chats', 'params', `TEXT NOT NULL DEFAULT '{}'`],
  ['chats', 'archived', 'INTEGER NOT NULL DEFAULT 0'],
  ['chats', 'summary', `TEXT NOT NULL DEFAULT ''`], // of the messages up to and including summary_to
  ['chats', 'summary_to', 'INTEGER NOT NULL DEFAULT 0'],
  ['chats', 'project_id', 'INTEGER REFERENCES projects ON DELETE SET NULL'],
  ['messages', 'model', `TEXT NOT NULL DEFAULT ''`],
  ['messages', 'tokens', 'INTEGER NOT NULL DEFAULT 0'],
  ['messages', 'images', `TEXT NOT NULL DEFAULT '[]'`], // JPEG as base64
  ['messages', 'cards', `TEXT NOT NULL DEFAULT '[]'`], // pages and files a tool showed, see lib/cards.js
]) {
  if (!db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  }
}

// What a model made in one answer, for Your library. The time is that of the last question in the chat. Looking inside the messages themselves would read gigabytes of video for every list.
export const listMade = (id) => `INSERT OR IGNORE INTO library
  SELECT m.id, e.key, iif(substr(e.value, 1, 4) = 'GkXf', 'video', 'picture'), '', c.updated FROM messages m JOIN chats c ON c.id = m.chat_id, json_each(m.images) e WHERE m.id = ${id}
  UNION ALL SELECT m.id, json_array_length(m.images) + e.key, 'page', e.value ->> 'title', c.updated FROM messages m JOIN chats c ON c.id = m.chat_id, json_each(m.cards) e WHERE m.id = ${id} AND e.value ->> 'kind' = 'page'`;
db.exec(`CREATE TRIGGER IF NOT EXISTS library_new AFTER INSERT ON messages
  WHEN new.role = 'assistant' AND (new.images <> '[]' OR new.cards <> '[]') BEGIN ${listMade('new.id')}; END`);

export const get = (sql, ...args) => db.prepare(sql).get(...args);
export const all = (sql, ...args) => db.prepare(sql).all(...args);
export const run = (sql, ...args) => db.prepare(sql).run(...args);

// Settings for the whole computer, changed by the admin.
const DEFAULTS = { context: 16384, keepMinutes: 10, signups: 0, chrome: 0, autoTest: 1, ollamaUrl: 'http://127.0.0.1:11434', phoneHost: '' };
export const setting = (key) => get('SELECT value FROM settings WHERE key = ?', key)?.value ?? DEFAULTS[key];
export const saveSetting = (key, value) => run('INSERT OR REPLACE INTO settings VALUES (?, ?)', key, value);
