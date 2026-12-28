import { execFile } from 'node:child_process';
import { closeSync, existsSync, openSync, readSync, readdirSync } from 'node:fs';
import { totalmem } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { DATA } from './db.js';
import { sizeOf } from './download.js';
import { UserError } from './errors.js';

// colibrì (github.com/JustVugg/colibri) runs mixture-of-experts models that are bigger than memory:
// it keeps the busiest experts in memory and reads the rest from the disk for each token.
// shortcut: unpacked by hand, see the README; add a button like the one for Whisper when other people install Titanium.
const HOME = process.env.COLIBRI || join(DATA, 'colibri', 'v2.4.0');
const PYTHON = process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
const COLI = join(HOME, 'coli');

// Architectures with experts to stream, from colibrì's docs/gguf.md.
const KNOWN = new Set(['qwen35moe', 'qwen3moe', 'flint', 'muse-spark', 'qwen4exp', 'qwen4moe', 'deepseek4', 'deepseek41',
  'inkling', 'inkling2', 'inkling2_loop', 'glm5-next', 'glm-dsa', 'mistral-large4', 'mimo2', 'kimi-k3']);
export const canStream = (architecture) => existsSync(COLI) && KNOWN.has(architecture);

export function architectureOf(file) {
  const head = Buffer.alloc(65_536);
  const fd = openSync(file, 'r');
  try { readSync(fd, head, 0, head.length, 0); } finally { closeSync(fd); }
  const key = head.indexOf('general.architecture');
  if (head.toString('latin1', 0, 4) !== 'GGUF' || key < 0) return;
  const at = key + 20 + 4; // after the key and the value's type
  return head.toString('utf8', at + 8, at + 8 + Number(head.readBigUInt64LE(at)));
}

// The same estimate as fit() in public/app.js.
const tooBig = (bytes, gpus) => bytes + 1.5e9 > (gpus[0]?.memory ?? 0) * 0.9 + totalmem() * 0.6;

// Whether colibrì runs this model from the disk instead of llama.cpp.
export function fromDisk(file, gpus) {
  const folder = dirname(file);
  const size = readdirSync(folder).filter((f) => f.endsWith('.gguf')).reduce((sum, f) => sum + sizeOf(join(folder, f)), 0);
  return tooBig(size, gpus) && canStream(architectureOf(file));
}

// How to start colibrì for this model, or nothing when llama.cpp should run it.
export async function colibriCommand(id, file, gpus, context, port, key) {
  if (!fromDisk(file, gpus)) return;
  const model = join(dirname(file), 'colibri');
  if (!existsSync(join(model, 'gguf.json'))) { // a small description beside the model, which is read in place
    await promisify(execFile)(PYTHON, [COLI, 'import', file, '--out', model], { windowsHide: true }).catch((e) => {
      console.error(e);
      throw new UserError(500, e.code === 'ENOENT' ? 'This model is bigger than memory and needs Python 3 to run from the disk. Install Python first.'
        : 'colibrì could not prepare this model. The terminal running Titanium shows the details.');
    });
  }
  return {
    bin: PYTHON,
    args: [COLI, 'serve', '--model', model, '--model-id', id, // it refuses requests for any other name
      '--host', '127.0.0.1', '--port', String(port), '--ctx', String(context), '--ngen', String(context),
      '--gpu', gpus.length ? 'auto' : 'none', '--auto-tier'],
    env: { COLI_API_KEY: key, PYTHONUTF8: '1' },
    caps: { reasoning_effort_levels: ['low', 'medium', 'high'] },
  };
}
