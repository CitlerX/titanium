import { execFile } from 'node:child_process';
import { statfs } from 'node:fs/promises';
import { cpus, freemem, totalmem } from 'node:os';
import { promisify } from 'node:util';
import { DATA } from './db.js';

// How busy this computer is now: all programs together, not only Titanium.
const ticks = () => cpus().reduce(([idle, all], { times }) => [idle + times.idle, all + Object.values(times).reduce((a, b) => a + b)], [0, 0]);
let before = ticks();
let processor = 0;

// "NVIDIA GeForce RTX 5060 Ti, 71, 14362, 16311, 65, 120.5" per card. A value the card does not know is [N/A].
export const readCards = (text) => text.trim().split('\n').filter(Boolean).map((line) => {
  const [name, ...rest] = line.split(', ');
  const [busy, used, total, heat, power] = rest.map((v) => (Number.isFinite(parseFloat(v)) ? parseFloat(v) : null));
  return { name, busy, used: used * 2 ** 20, total: total * 2 ** 20, heat, power };
}).filter((c) => c.busy != null || c.total); // "No devices were found" is not a card

// shortcut: only NVIDIA cards; other makers have no small program that tells this on every system.
export const cards = () => promisify(execFile)('nvidia-smi', ['--query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw', '--format=csv,noheader,nounits'], { windowsHide: true, timeout: 3000 })
  .then(({ stdout }) => readCards(stdout), () => []);

async function measure() {
  const now = ticks();
  const all = now[1] - before[1];
  if (all > 0) processor = Math.round(100 * (1 - (now[0] - before[0]) / all));
  before = now;
  const [gpus, disk] = await Promise.all([cards(), statfs(DATA)]);
  const memory = totalmem();
  return { processor, memory: { used: memory - freemem(), total: memory }, gpus, disk: { used: (disk.blocks - disk.bfree) * disk.bsize, total: disk.blocks * disk.bsize } };
}

let last;
let at = -1000;
// One measurement a second is shared by everyone who looks.
export function hardware() {
  if (performance.now() - at >= 1000) { // not the clock, which can be set back
    at = performance.now();
    last = measure();
  }
  return last;
}
