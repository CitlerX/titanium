import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DATA } from './db.js';
import { download, extract, findProgram, sizeOf } from './download.js';
import { UserError } from './errors.js';

// Makes pictures from text with stable-diffusion.cpp and Z-Image-Turbo, on this computer only.
// Pinned with checksums from the release page and Hugging Face. To upgrade, change the build and all three columns.
const BUILD = 'master-1352-400a530';
const ASSETS = {
  'win32-x64': ['win-vulkan-x64.zip', 23999917, '8deed846e8ca3d3aff009f64bbde37b23719b9484e8fd091382640bfecce694a'],
  'linux-x64': ['Linux-Ubuntu-24.04-x86_64-vulkan.zip', 40653433, '62a5d3f3913ec80cda499c2d2bd52e6d2e49eff6aa021dfbb2a5aa2bb8193d61'],
  'darwin-arm64': ['Darwin-macOS-26.7.3-arm64.zip', 49982121, '102e391f5a3cebfba1c31aa78d00bf3f26a6f5fcb013e5100797234af396a904'],
};
const MODELS = {
  '--diffusion-model': ['leejet/Z-Image-Turbo-GGUF/resolve/c61c0e422dc8b541b7548cf33a4ef8302b0f8085/z_image_turbo-Q8_0.gguf', 6577440704, 'df1c5baa86d1398c979495a6072dbcee79444fdb884a2445582ba0769c44e9a1'],
  '--llm': ['unsloth/Qwen3-4B-Instruct-2507-GGUF/resolve/a06e946bb6b655725eafa393f4a9745d460374c9/Qwen3-4B-Instruct-2507-Q4_K_M.gguf', 2497281120, '3605803b982cb64aead44f6c1b2ae36e3acdb41d8e46c8a94c6533bc4c67e597'],
  '--vae': ['Comfy-Org/z_image_turbo/resolve/6fc90a3b1b653e935a0d175e260736de25b84df5/split_files/vae/ae.safetensors', 335304388, 'afc8e28272cd15db3919bacdb6918ce9c1ed22e96cb12c4d5ed0fba823529e38'],
};
export const PICTURES = 'titanium/Z-Image-Turbo'; // its name among the models
export const SHAPES = { square: [1024, 1024], wide: [1280, 720], tall: [720, 1280] };

const HOME = join(DATA, 'images');
const DIR = join(HOME, BUILD);
const asset = ASSETS[`${process.platform}-${process.arch}`];
const local = (path) => join(HOME, path.split('/').pop());
const program = () => process.env.SD_CLI || findProgram(DIR, 'sd-cli');
const complete = () => program() && Object.values(MODELS).every(([path, size]) => sizeOf(local(path)) === size);

let turn = Promise.resolve();

export const images = {
  status: complete() ? 'ready' : 'missing', // missing, installing, ready
  done: 0,
  total: asset ? asset[1] + Object.values(MODELS).reduce((sum, [, size]) => sum + size, 0) : 0,
  error: null,

  async install() {
    if (images.status !== 'missing') return;
    if (!asset) throw new UserError(501, 'There is no ready-made picture maker for this computer. Build stable-diffusion.cpp and set SD_CLI to its sd-cli.');
    Object.assign(images, { status: 'installing', error: null, done: 0 });
    const [name, size, sha256] = asset;
    const archive = join(HOME, name);
    try {
      await mkdir(DIR, { recursive: true });
      if (!program()) {
        await download(`https://github.com/leejet/stable-diffusion.cpp/releases/download/${BUILD}/sd-master-400a530-bin-${name}`, archive,
          { size, sha256, onProgress: (done) => { images.done = done; } });
        await extract(archive, DIR);
        await rm(archive);
        if (!program()) throw new Error('sd-cli is missing from the archive.');
      }
      let before = size;
      for (const [path, bytes, sum] of Object.values(MODELS)) {
        const start = before;
        await download(`https://huggingface.co/${path}`, local(path), { size: bytes, sha256: sum, onProgress: (done) => { images.done = start + done; } });
        before += bytes;
      }
      images.status = 'ready';
    } catch (e) {
      console.error(e);
      Object.assign(images, { status: 'missing', error: `The picture maker was not installed. ${e.message}` });
    }
  },

  // Gives a JPEG as base64. Pictures wait for each other, because each one needs most of the graphics card.
  async make(prompt, shape, { signal, onStep, before }) {
    const mine = turn.then(async () => {
      signal.throwIfAborted();
      await before(); // frees the graphics card
      return run(prompt, SHAPES[shape], signal, onStep);
    });
    turn = mine.catch(() => {});
    return mine;
  },
};

async function run(prompt, [width, height], signal, onStep) {
  const name = join(HOME, randomUUID());
  try {
    await mkdir(HOME, { recursive: true });
    await writeFile(`${name}.txt`, prompt); // in a file, so no letter is lost and nothing is read as an option
    await new Promise((resolve, reject) => {
      const proc = spawn(program(), [...Object.entries(MODELS).flatMap(([option, [path]]) => [option, local(path)]), '--prompt-file', `${name}.txt`, '-o', `${name}.jpg`,
        '-W', String(width), '-H', String(height), '--steps', '8', '--cfg-scale', '1', '-s', '-1'], { signal, windowsHide: true }); // -1 gives a new picture every time
      let log = '';
      for (const pipe of [proc.stdout, proc.stderr]) {
        pipe.setEncoding('utf8').on('data', (d) => {
          log = (log + d).slice(-4000);
          const step = [...d.matchAll(/\| (\d+)\/8 /g)].at(-1);
          if (step) onStep(Number(step[1]));
        });
      }
      proc.on('error', reject);
      proc.on('close', (code) => {
        if (code === 0) return resolve();
        if (signal.aborted) return; // the person pressed stop
        console.error(`sd-cli stopped with ${code}:\n${log}`);
        reject(new UserError(500, 'The picture could not be made. The terminal running Titanium shows the details.'));
      });
    });
    return (await readFile(`${name}.jpg`)).toString('base64');
  } finally {
    for (const end of ['txt', 'jpg']) await rm(`${name}.${end}`, { force: true });
  }
}
