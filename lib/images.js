import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DATA } from './db.js';
import { claimSpace, download, extract, findProgram, sizeOf } from './download.js';
import { UserError } from './errors.js';

// Makes pictures and short videos from text with stable-diffusion.cpp, on this computer only.
// Pinned with checksums from the release page and Hugging Face. To upgrade, change the build and all three columns.
const BUILD = 'master-1352-400a530';
const ASSETS = {
  'win32-x64': ['win-vulkan-x64.zip', 23999917, '8deed846e8ca3d3aff009f64bbde37b23719b9484e8fd091382640bfecce694a'],
  'linux-x64': ['Linux-Ubuntu-24.04-x86_64-vulkan.zip', 40653433, '62a5d3f3913ec80cda499c2d2bd52e6d2e49eff6aa021dfbb2a5aa2bb8193d61'],
  'darwin-arm64': ['Darwin-macOS-26.7.3-arm64.zip', 49982121, '102e391f5a3cebfba1c31aa78d00bf3f26a6f5fcb013e5100797234af396a904'],
};

const HOME = join(DATA, 'images');
const DIR = join(HOME, BUILD);
const asset = ASSETS[`${process.platform}-${process.arch}`];
const local = (path) => join(HOME, path.split('/').pop());
const program = () => process.env.SD_CLI || findProgram(DIR, 'sd-cli');

let turn = Promise.resolve(); // pictures and videos wait for each other, because each one needs most of the graphics card
let fetching; // both makers use the same program
let drawing; // the program that is working now
process.on('exit', () => drawing?.kill());

const getProgram = (onProgress) => fetching ??= (async () => {
  if (program()) return;
  const [name, size, sha256] = asset;
  const archive = join(HOME, name);
  await download(`https://github.com/leejet/stable-diffusion.cpp/releases/download/${BUILD}/sd-master-400a530-bin-${name}`, archive, { size, sha256, onProgress });
  await extract(archive, DIR);
  await rm(archive);
  if (!program()) throw new Error('sd-cli is missing from the archive.');
})().finally(() => { fetching = null; });

// `what` is the word for the result, `end` its file type, `steps` how many rounds it draws and `args` what the model needs.
function maker({ id, what, end, steps, shapes, args, files }) {
  const self = {
    id, what, steps, shapes,
    status: program() && Object.values(files).every(([path, size]) => sizeOf(local(path)) === size) ? 'ready' : 'missing', // missing, installing, ready
    done: 0,
    total: (asset?.[1] ?? 0) + Object.values(files).reduce((sum, [, size]) => sum + size, 0),
    error: null,

    async install() {
      if (self.status !== 'missing') return;
      if (!asset && !program()) throw new UserError(501, `There is no ready-made ${what} maker for this computer. Build stable-diffusion.cpp and set SD_CLI to its sd-cli.`);
      Object.assign(self, { status: 'installing', error: null, done: 0 });
      let release;
      try {
        await mkdir(HOME, { recursive: true });
        release = await claimSpace(HOME, () => Object.values(files).reduce((sum, [path, size]) => sum + size - (sizeOf(local(path)) || sizeOf(`${local(path)}.part`)), 0));
        await getProgram((done) => { self.done = done; });
        let before = asset?.[1] ?? 0;
        for (const [path, size, sha256] of Object.values(files)) {
          const start = before;
          await download(`https://huggingface.co/${path}`, local(path), { size, sha256, onProgress: (done) => { self.done = start + done; } });
          before += size;
        }
        self.status = 'ready';
      } catch (e) {
        console.error(e);
        Object.assign(self, { status: 'missing', error: `The ${what} maker was not installed. ${e.message}` });
      } finally {
        release?.();
      }
    },

    // Gives the file as base64.
    async make(prompt, shape, { signal, onStep, before }) {
      const mine = turn.then(async () => {
        signal.throwIfAborted();
        await before(); // frees the graphics card
        const [width, height] = shapes[shape];
        return run(prompt, [...Object.entries(files).flatMap(([option, [path]]) => [option, local(path)]), ...args,
          '-W', String(width), '-H', String(height), '--steps', String(steps), '--cfg-scale', '1', '-s', '-1'], { what, end, steps, signal, onStep }); // -1 gives a new one every time
      });
      turn = mine.catch(() => {});
      return mine;
    },
  };
  return self;
}

async function run(prompt, args, { what, end, steps, signal, onStep }) {
  const name = join(HOME, randomUUID());
  try {
    await writeFile(`${name}.txt`, prompt); // in a file, so no letter is lost and nothing is read as an option
    await new Promise((resolve, reject) => {
      const proc = spawn(program(), [...args, '--prompt-file', `${name}.txt`, '-o', `${name}.${end}`], { signal, windowsHide: true });
      drawing = proc;
      const round = new RegExp(`\\| (\\d+)/${steps} `, 'g');
      let log = '';
      for (const pipe of [proc.stdout, proc.stderr]) {
        pipe.setEncoding('utf8').on('data', (d) => {
          log = (log + d).slice(-4000);
          const step = [...d.matchAll(round)].at(-1);
          if (step) onStep(Number(step[1]));
        });
      }
      proc.on('error', (e) => { if (!proc.pid) reject(e); }); // a stopped one still closes, and holds its files until then
      proc.on('close', (code) => {
        if (code === 0) return resolve();
        if (signal.aborted) return reject(signal.reason); // the person pressed stop
        console.error(`sd-cli stopped with ${code}:\n${log}`);
        reject(new UserError(500, `The ${what} could not be made. The terminal running Titanium shows the details.`));
      });
    });
    const data = await readFile(`${name}.${end}`).catch(() => '');
    if (!data.length) throw new UserError(500, `The ${what} came out empty. Try again.`);
    return data.toString('base64');
  } finally {
    for (const e of ['txt', end]) await rm(`${name}.${e}`, { force: true });
  }
}

export const images = maker({
  id: 'titanium/Z-Image-Turbo', what: 'picture', end: 'jpg', steps: 8, args: [],
  shapes: { square: [1024, 1024], wide: [1280, 720], tall: [720, 1280] },
  files: {
    '--diffusion-model': ['leejet/Z-Image-Turbo-GGUF/resolve/c61c0e422dc8b541b7548cf33a4ef8302b0f8085/z_image_turbo-Q8_0.gguf', 6577440704, 'df1c5baa86d1398c979495a6072dbcee79444fdb884a2445582ba0769c44e9a1'],
    '--llm': ['unsloth/Qwen3-4B-Instruct-2507-GGUF/resolve/a06e946bb6b655725eafa393f4a9745d460374c9/Qwen3-4B-Instruct-2507-Q4_K_M.gguf', 2497281120, '3605803b982cb64aead44f6c1b2ae36e3acdb41d8e46c8a94c6533bc4c67e597'],
    '--vae': ['Comfy-Org/z_image_turbo/resolve/6fc90a3b1b653e935a0d175e260736de25b84df5/split_files/vae/ae.safetensors', 335304388, 'afc8e28272cd15db3919bacdb6918ce9c1ed22e96cb12c4d5ed0fba823529e38'],
  },
});

// FastWan is Wan 2.2 trained to finish in three rounds. The sigmas, the sizes and the 24 pictures a second are what it was trained with. Smaller videos are faster but look smeared.
export const videos = maker({
  id: 'titanium/FastWan2.2', what: 'video', end: 'webm', steps: 3,
  args: ['-M', 'vid_gen', '--sampling-method', 'lcm', '--sigmas', '1,0.757,0.522,0', '--video-frames', '121', '--fps', '24', '--compression-quality', '75', '--vae-tiling', '--vae-tile-overlap', '0.25'],
  shapes: { square: [960, 960], wide: [1280, 704], tall: [704, 1280] },
  files: {
    '--diffusion-model': ['Green-Sky/FastWan2.2-TI2V-5B-FullAttn-GGUF/resolve/3e8fe5537b1200654868aa24ea8d0f4012fb3a1e/FastWan2.2-TI2V-5B-q8_0.gguf', 5412844128, 'b62f50ff87c4dfa2910c6883d45015e05b709366581698b302e259e7f25c9208'],
    '--t5xxl': ['city96/umt5-xxl-encoder-gguf/resolve/b535255bee98c2b0a59ea7c0ae2dcd0c6657b3b7/umt5-xxl-encoder-Q8_0.gguf', 6043068256, '2521d4de0bf9e1cc6549866463ceae85e4ec3239bc6063f7488810be39033bbc'],
    '--vae': ['QuantStack/Wan2.2-TI2V-5B-GGUF/resolve/57437632ddd08bdcbd1508c866aa22e126ed51d2/VAE/Wan2.2_VAE.safetensors', 1409400960, 'e40321bd36b9709991dae2530eb4ac303dd168276980d3e9bc4b6e2b75fed156'],
  },
});
