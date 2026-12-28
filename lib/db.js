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
  ['messages', 'model', `TEXT NOT NULL DEFAULT ''`],
  ['messages', 'tokens', 'INTEGER NOT NULL DEFAULT 0'],
  ['messages', 'images', `TEXT NOT NULL DEFAULT '[]'`], // JPEG as base64
]) {
  if (!db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  }
}

export const get = (sql, ...args) => db.prepare(sql).get(...args);
export const all = (sql, ...args) => db.prepare(sql).all(...args);
export const run = (sql, ...args) => db.prepare(sql).run(...args);

// Settings for the whole computer, changed by the admin.
const DEFAULTS = { context: 16384, keepMinutes: 10, signups: 0, chrome: 0, ollamaUrl: 'http://127.0.0.1:11434', phoneHost: '' };
export const setting = (key) => get('SELECT value FROM settings WHERE key = ?', key)?.value ?? DEFAULTS[key];
export const saveSetting = (key, value) => run('INSERT OR REPLACE INTO settings VALUES (?, ?)', key, value);
