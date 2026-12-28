import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, relative, isAbsolute } from 'node:path';
import { promisify } from 'node:util';
import { DATA } from './db.js';

// Graphify (github.com/Graphify-Labs/graphify) reads a code project once and keeps a map of what is where and what uses what.
// It works on this computer only, and the map is kept in Titanium's data folder, not in the project.
// shortcut: installed by hand, see the README; add a button like the one for Whisper when other people ask for it.
const HOME = process.env.GRAPHIFY || join(DATA, 'graphify');
const PROGRAM = process.platform === 'win32' ? join(HOME, 'Scripts', 'graphify.exe') : join(HOME, 'bin', 'graphify');
export const canMap = existsSync(PROGRAM);

const APP = join(import.meta.dirname, '..');
// Without keys Graphify cannot send code to an online model.
const NO_KEYS = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/KEY|TOKEN|SECRET/i.test(name)));
const made = new Map(); // folder -> when its map was last brought up to date

async function graphify(args, home, signal) {
  const { stdout } = await promisify(execFile)(PROGRAM, args, { cwd: home, signal, windowsHide: true, timeout: 120_000, maxBuffer: 16 << 20,
    env: { ...NO_KEYS, GRAPHIFY_OUT: home, GRAPHIFY_NO_TIPS: '1', PYTHONUTF8: '1' } });
  return stdout;
}

// `command`: query (where is something), or affected (what uses a name).
export async function askMap(folder, command, words, signal) {
  const inside = relative(folder, DATA);
  // Titanium's own folder tells Graphify to leave the data out, in .gitignore. No other folder does.
  if (!inside.startsWith('..') && !isAbsolute(inside) && relative(folder, APP)) throw new Error('That folder is too wide. Give the folder of one project.');
  const asked = String(words ?? '').replace(/^[\s-]+/, ''); // a leading - would be read as an option
  if (!asked) throw new Error('Say what to look for.');
  const home = join(DATA, 'codemaps', createHash('sha256').update(folder.toLowerCase()).digest('hex').slice(0, 16));
  if (!(Date.now() - made.get(folder) < 60_000)) {
    await mkdir(home, { recursive: true });
    await rm(join(home, 'graph.json'), { force: true }); // Graphify would add every link again. What it read is still in its cache.
    await graphify(['update', folder, '--no-cluster'], home, signal).catch((e) => {
      signal.throwIfAborted();
      throw new Error(e.killed ? 'That folder is too big. Give the folder of one project.' : `No code could be read there. ${String(e.stderr || e.stdout || e.message).trim().slice(-300)}`);
    });
    if (!existsSync(join(home, 'graph.json'))) throw new Error('There is no code in that folder.');
    const map = JSON.parse(await readFile(join(home, 'graph.json'), 'utf8'));
    const code = map.nodes.filter((n) => n.file_type === 'code'); // headings in documents would win over the names in the code
    const ids = new Set(code.map((n) => n.id));
    if (code.length) await writeFile(join(home, 'graph.json'), JSON.stringify({ ...map, nodes: code, links: map.links.filter((l) => ids.has(l.source) && ids.has(l.target)) }));
    made.set(folder, Date.now());
  }
  const found = await graphify([command, asked, '--graph', join(home, 'graph.json')], home, signal);
  return `Files are in ${folder}. L141 is line 141: use read_file with start 141 to see the code there. Never count or guess a line number yourself.\n${found.replaceAll(' community=]', ']').trim()}`;
}
