import { createReadStream } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { basename, extname } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { UserError } from './errors.js';

// What a model can show in the chat: a page it made, and files from this computer.
const MOST_HTML = 300_000; // characters
const MOST_TEXT = 4000;
// No HTML or SVG here: those can hold scripts, so they are shown as text.
const TYPES = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', bmp: 'image/bmp',
  mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', ogv: 'video/ogg',
  mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', opus: 'audio/ogg', m4a: 'audio/mp4', aac: 'audio/aac', flac: 'audio/flac',
};
const shown = new Map(); // random id -> { userId, name, type, find }

const wanted = (value, what, most) => {
  const words = typeof value === 'string' ? value.trim() : '';
  if (!words) throw new Error(`The value ${what} is missing.`);
  if (words.length > most) throw new Error(`The ${what} is too long. Use at most ${most} characters.`);
  return words;
};

// The start of a text file, or null when it is something else.
async function startOf(p) {
  const file = await open(p);
  try {
    const { buffer, bytesRead } = await file.read(Buffer.alloc(MOST_TEXT * 4), 0, MOST_TEXT * 4, 0);
    const words = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, bytesRead), { stream: true }); // stream: the last letter may be cut in two
    return words.includes('\0') ? null : words.slice(0, MOST_TEXT);
  } catch (e) {
    if (e.code === 'ERR_ENCODING_INVALID_ENCODED_DATA') return null;
    throw e;
  } finally {
    await file.close();
  }
}

export const cardTools = (path, text) => ({
  show_page: { free: true, description: 'Show a page you made in the chat: a chart, drawing, small app or game. To change it, call this again with the same title and the whole new page.',
    parameters: { title: text('Short name of the page'), html: text('One whole HTML document with all its CSS, JavaScript and SVG inside. It has no internet, so no libraries or pictures from other addresses, and it cannot store anything.') },
    run: async (a, signal, { tell }) => {
      const title = wanted(a.title, 'title', 100);
      tell({ card: { kind: 'page', title, html: wanted(a.html, 'html', MOST_HTML) } });
      return `The user sees the page “${title}”. Do not repeat its code in your answer.`;
    } },
  show_file: { free: true, description: 'Show a file from this computer in the chat, with a button to save it. Pictures, sound and video play there, text is shown shortened.', parameters: { path: text('Full path') },
    run: async (a, signal, { userId, tell }) => {
      const p = await path(a.path);
      const about = await stat(p);
      if (!about.isFile()) throw new Error('That is not a file. Give the full path of one file.');
      const type = TYPES[extname(p).slice(1).toLowerCase()] ?? 'application/octet-stream';
      const media = type.split('/')[0];
      const words = media === 'application' ? await startOf(p) : null;
      const id = randomUUID();
      const name = basename(p);
      shown.set(id, { userId, name, type, find: () => path(p) });
      if (shown.size > 1000) shown.delete(shown.keys().next().value);
      tell({ card: { kind: 'file', id, name, size: about.size, media, ...(words !== null && { text: words, cut: about.size > Buffer.byteLength(words) }) } });
      return `The user sees the file ${name}.`;
    } },
  notify_user: { free: true, extra: true, description: 'Send the user a short notice, for example when a long job is done.', parameters: { text: text('One short sentence') },
    run: async (a, signal, { tell }) => {
      tell({ notify: wanted(a.text, 'text', 200) });
      return 'The notice was sent to the page with the chat.';
    } },
});

// A page with the same title takes the place of the older one in the same answer.
export function putCard(cards, card) {
  const old = card.kind === 'page' ? cards.findIndex((c) => c.kind === 'page' && c.title === card.title) : -1;
  if (old < 0) cards.push(card); else cards[old] = card;
}

// Players ask for parts, to jump in a video.
export function partOf(req, size) {
  const [, from, to] = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '') ?? [];
  const start = Number(from ?? 0);
  const end = Math.min(to ? Number(to) : Infinity, size - 1);
  const part = from !== undefined && start <= end;
  return { status: part ? 206 : 200, start: part ? start : 0, end: part ? end : size - 1, headers: {
    'content-length': part ? end - start + 1 : size,
    'accept-ranges': 'bytes',
    ...(part && { 'content-range': `bytes ${start}-${end}/${size}` }),
  } };
}

export async function sendShown(req, res, userId, id) {
  const file = shown.get(id);
  const gone = new UserError(404, 'This file has to be shown again. Ask the model for it.');
  if (file?.userId !== userId) throw gone;
  // Looked up again, because a link to a closed folder may have taken its place.
  const p = await file.find().catch(() => { throw gone; });
  const about = await stat(p).catch(() => { throw gone; });
  if (!about.isFile()) throw gone;
  const { status, start, end, headers } = partOf(req, about.size);
  const name = encodeURIComponent(file.name.toWellFormed()).replace(/['()*!]/g, (c) => `%${c.charCodeAt(0).toString(16)}`);
  res.writeHead(status, {
    'content-type': file.type,
    // Always a download when opened by itself. Pictures and players on the page do not mind.
    'content-disposition': `attachment; filename*=UTF-8''${name}`,
    'cache-control': 'no-store',
    ...headers,
  });
  if (!about.size) return res.end();
  await pipeline(createReadStream(p, { start, end }), res);
}
