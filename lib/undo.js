import { createHash } from 'node:crypto';
import { copyFile, mkdir, readdir, rm } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { DATA } from './db.js';

// The earlier versions of files that tools changed. The name of each says when it was kept and of which file.
const UNDO = join(DATA, 'undo');
const DAYS = 30;
const idOf = (p) => createHash('sha256').update(process.platform === 'win32' ? p.toLowerCase() : p).digest('hex').slice(0, 16);

let last = 0; // two versions kept in the same moment need different names
// Keeps the version of a file that is about to change. `p` comes from path() in tools.js.
export async function keep(p) {
  await mkdir(UNDO, { recursive: true });
  last = Math.max(Date.now(), last + 1);
  await copyFile(p, join(UNDO, `${last}-${idOf(p)}-${basename(p).slice(-60)}`)).catch((e) => { if (e.code !== 'ENOENT') throw e; });
  await cleanUp().catch((e) => console.error('Old versions of files could not be removed:', e.message)); // the change itself must go on
}

// By the time in the name, because a copied file keeps its own older date.
async function cleanUp() {
  for (const name of await readdir(UNDO)) {
    const kept = /^(\d{13})-[0-9a-f]{16}-/.exec(name)?.[1]; // an older Titanium promised to keep its copies, and named them otherwise
    if (kept && Date.now() - kept > DAYS * 24 * 3600_000) await rm(join(UNDO, name), { force: true });
  }
}

export async function undo(p) {
  await cleanUp().catch(() => {}); // first, or keep() below could remove the version that is wanted
  const id = idOf(p);
  const kept = (await readdir(UNDO).catch(() => [])).filter((name) => name.split('-')[1] === id).sort().at(-1);
  if (!kept) throw new Error(`No earlier version of that file is kept. Only changes made by tools in the last ${DAYS} days can be undone.`);
  await keep(p);
  await copyFile(join(UNDO, kept), p);
  return 'The earlier version is back. Undo again to get the change back.';
}
