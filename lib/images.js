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
let fetching; // all makers use the same program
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

// `what` is the word for the result and `end` its file type. `steps` is how many rounds it draws and `args` what the model needs.
// `needs` is how many GB of graphics memory it works well with. `rank` orders the looks, see the list below.
// Files whose option does not start with -- are found by the program itself.
function maker({ id, name, what, end, about, needs, rank, licence, steps, shapes, args, files }) {
  let stop; // the download that is running: { abort, finished }
  let removed; // resolves when the files are gone
  const self = {
    id, name, what, about, needs, rank, licence, steps, shapes,
    status: program() && Object.values(files).every(([path, size]) => sizeOf(local(path)) === size) ? 'ready' : 'missing', // missing, installing, ready
    done: 0,
    total: (asset?.[1] ?? 0) + Object.values(files).reduce((sum, [, size]) => sum + size, 0),
    error: null,

    install() {
      if (self.status !== 'missing') return Promise.resolve();
      if (!asset && !program()) throw new UserError(501, `There is no ready-made ${what} maker for this computer. Build stable-diffusion.cpp and set SD_CLI to its sd-cli.`);
      Object.assign(self, { status: 'installing', error: null, done: 0 });
      stop = { abort: new AbortController() };
      return stop.finished = fetchAll(stop.abort.signal);
    },

    // Stops a running download, and takes its files away. No two makers share a file.
    async remove() {
      if (self.working) throw new UserError(409, `It is making a ${what} now. Delete it when that is done.`);
      return removed ??= (async () => {
        stop?.abort.abort();
        await stop?.finished;
        self.status = 'missing';
        self.error = null;
        for (const [path] of Object.values(files)) for (const f of [local(path), `${local(path)}.part`]) await rm(f, { force: true, maxRetries: 5, retryDelay: 200 });
      })().finally(() => { removed = null; });
    },

    // Gives the file as base64.
    async make(prompt, shape, { signal, onStep, before }) {
      const mine = turn.then(async () => {
        signal.throwIfAborted();
        if (self.status !== 'ready') throw new UserError(409, `The ${what} maker was deleted.`);
        self.working = true;
        try {
          await before(); // frees the graphics card
          const [width, height] = shapes[shape];
          return await run(prompt, [...Object.entries(files).filter(([option]) => option.startsWith('--')).flatMap(([option, [path]]) => [option, local(path)]), ...args,
            '-W', String(width), '-H', String(height), '--steps', String(steps), '--cfg-scale', '1', '-s', '-1'], { what, end, steps, signal, onStep }); // -1 gives a new one every time
        } finally {
          self.working = false;
        }
      });
      turn = mine.catch(() => {});
      return mine;
    },
  };

  async function fetchAll(signal) {
    let release;
    try {
      await removed;
      await mkdir(HOME, { recursive: true });
      release = await claimSpace(HOME, () => Object.values(files).reduce((sum, [path, size]) => sum + size - (sizeOf(local(path)) || sizeOf(`${local(path)}.part`)), 0));
      await getProgram((done) => { self.done = done; });
      let before = asset?.[1] ?? 0;
      for (const [path, size, sha256] of Object.values(files)) {
        const start = before;
        await download(`https://huggingface.co/${path}`, local(path), { size, sha256, signal, onProgress: (done) => { self.done = start + done; } });
        before += size;
      }
      self.status = 'ready';
    } catch (e) {
      if (!signal.aborted) console.error(e);
      Object.assign(self, { status: 'missing', error: signal.aborted ? null : `${name} was not installed. ${e.message}` });
    } finally {
      release?.();
    }
  }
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

// The best looking ones first, by public rankings of December 2026 (artificialanalysis.ai, open weights) and, for videos, side by side tests.
// A computer can measure time and memory but not beauty, so this decides until a person has compared them.
export const makers = [
  maker({
    id: 'titanium/Qwen-Image-2.1-Turbo', name: 'Qwen-Image-2.1 Turbo', what: 'picture', end: 'jpg', steps: 8, rank: 3, needs: 12,
    about: 'Follows long descriptions closely and writes readable text.',
    licence: ['Research use only', 'https://huggingface.co/Qwen/Qwen-Image-2.1-Turbo/blob/main/LICENSE'],
    args: ['--sigmas', 'qwen-image-2.1-turbo', '--sampling-method', 'euler'],
    shapes: { square: [1024, 1024], wide: [1280, 736], tall: [736, 1280] }, // it needs sizes that 32 divides
    files: {
      '--diffusion-model': ['unsloth/Qwen-Image-2.1-Turbo-GGUF/resolve/bd53e520a64472adaff780da0b2f2d7eb1605e30/qwen-image-2.1-turbo-Q8_0.gguf', 7640860480, '399d2ddc3636f36456e2f5bfa57187da4e38721bc046430317f42a9eab5b1712'],
      '--llm': ['Qwen/Qwen3-VL-8B-Instruct-GGUF/resolve/f982a07559d4a2f6c8744d840bf6fccab30eea96/Qwen3VL-8B-Instruct-Q4_K_M.gguf', 5027784800, '67d1659bfe71b89d50b45a4ad1a9e5b997e5bb16ce5da66a6a6167abd569e9e2'],
      '--vae': ['Comfy-Org/Qwen-Image-2.1/resolve/aacf31a6d48e707f352ecba714cee0680da3479b/vae/qwen_image_2.1_vae_bf16.safetensors', 675509688, 'bb21f7473051e1ac368515dd3f2e15cd44d7a11748ee8823e1ddca3e4876b7c9'],
    },
  }),
  maker({
    id: 'titanium/FLUX.3-Klein', name: 'FLUX.3 Klein', what: 'picture', end: 'jpg', steps: 16, rank: 2, needs: 10,
    about: 'Strong at photos and light.',
    licence: ['Non-commercial, with exceptions', 'https://huggingface.co/unsloth/flux-3-image-klein-GGUF/blob/main/LICENSE.md'],
    args: ['--sampling-method', 'euler'],
    shapes: { square: [1024, 1024], wide: [1280, 720], tall: [720, 1280] },
    files: {
      '--diffusion-model': ['leejet/flux-3-image-klein-GGUF/resolve/57dfa91df2284f4985a4107c399d05d12e0f9b63/flux3-image-klein-Q8_0.gguf', 6151716032, '8b71ffd749bcacbd50cc0acca4f2d31a044c94412743e1e780db99bf13f89752'],
      '--llm': ['Qwen/Qwen3-VL-4B-Instruct-GGUF/resolve/1cd86afb9a95c410a6038ab3b40d8b578c892266/Qwen3VL-4B-Instruct-Q4_K_M.gguf', 2497281664, '66358cb18bb6b3b1b6675aa412c7a88ef01d228f481184d13668e5201c730a0a'],
      '--vae': ['Comfy-Org/flux2-dev/resolve/9630c1b4b6e690497ae0c19bb6b1b35d4ebedcb7/split_files/vae/flux2-vae.safetensors', 336213556, 'd64f3a68e1cc4f9f4e29b6e0da38a0204fe9a49f2d4053f0ec1fa1ca02f9c4b5'],
    },
  }),
  maker({
    id: 'titanium/Z-Image-Turbo', name: 'Z-Image-Turbo', what: 'picture', end: 'jpg', steps: 8, rank: 1, needs: 8, args: [],
    about: 'Older and lighter. Free to use for anything.',
    licence: ['Apache 2.0', 'https://huggingface.co/Tongyi-MAI/Z-Image-Turbo'],
    shapes: { square: [1024, 1024], wide: [1280, 720], tall: [720, 1280] },
    files: {
      '--diffusion-model': ['leejet/Z-Image-Turbo-GGUF/resolve/c61c0e422dc8b541b7548cf33a4ef8302b0f8085/z_image_turbo-Q8_0.gguf', 6577440704, 'df1c5baa86d1398c979495a6072dbcee79444fdb884a2445582ba0769c44e9a1'],
      '--llm': ['unsloth/Qwen3-4B-Instruct-2507-GGUF/resolve/a06e946bb6b655725eafa393f4a9745d460374c9/Qwen3-4B-Instruct-2507-Q4_K_M.gguf', 2497281120, '3605803b982cb64aead44f6c1b2ae36e3acdb41d8e46c8a94c6533bc4c67e597'],
      '--vae': ['Comfy-Org/z_image_turbo/resolve/6fc90a3b1b653e935a0d175e260736de25b84df5/split_files/vae/ae.safetensors', 335304388, 'afc8e28272cd15db3919bacdb6918ce9c1ed22e96cb12c4d5ed0fba823529e38'],
    },
  }),
  // Draws a small video in 8 steps, makes it twice as big and refines it in 3 more. The numbers are Lightricks' own for this version.
  maker({
    id: 'titanium/LTX-2.5', name: 'LTX-2.5', what: 'video', end: 'webm', steps: 8, rank: 2, needs: 16,
    about: 'Videos of 5 seconds with sound.',
    licence: ['LTX community licence', 'https://github.com/Lightricks/LTX-2/blob/main/LICENSE-2_x'],
    args: ['-M', 'vid_gen', '--sampling-method', 'euler_a', '--sigmas', '1,0.99375,0.9875,0.98125,0.975,0.909375,0.725,0.421875,0',
      '--hires', '--hires-upscalers-dir', HOME, '--hires-upscaler', 'ltx-2.5-latent-spatial-upscaler-x2-bf16-1.0', '--hires-sigmas', '0.909375,0.725,0.421875,0',
      '--video-frames', '121', '--fps', '24', '--compression-quality', '75', '--vae-tiling', '--vae-tile-overlap', '0.25'],
    shapes: { square: [480, 480], wide: [640, 352], tall: [352, 640] },
    files: {
      '--diffusion-model': ['unsloth/LTX-2.5-GGUF/resolve/ac3c540c6025903784336e99b2dc179385c4c3b7/distilled/ltx-2.5-22b-distilled-Q4_K_M.gguf', 13584703872, 'ba40d53770314e69e88361661e55c6cc3b12a363646ba2ea53c8bcd459b66747'],
      '--llm': ['comfyicu/LTX-2.5/resolve/1026e00f808dbd9601911479b22d65b760737dc8/text_encoders/gemma4-12b-with-proj-ltx-2.5-comfy-int8-convrot.safetensors', 15372971786, '09a89e084de1a149c3de60cfe9dfd3e5161967eb09eea39e806fcdeffdd568de'],
      '--vae': ['unsloth/LTX-2.5-GGUF/resolve/ac3c540c6025903784336e99b2dc179385c4c3b7/vae/ltx-2.5-video-vae-conv-bf16.safetensors', 1452269922, '685b06ee3d9b2039647698fc4ea33175112462fc374e2777312c907897dfce8d'],
      '--audio-vae': ['unsloth/LTX-2.5-GGUF/resolve/ac3c540c6025903784336e99b2dc179385c4c3b7/vae/ltx-2.5-audio-vae-bf16.safetensors', 364866540, 'c52733d37f6a7fb7949c3dc0fb468c6cb2169e4d836983a73babb9f0d54837a5'],
      upscaler: ['comfyicu/LTX-2.5/resolve/1026e00f808dbd9601911479b22d65b760737dc8/latent_upscale_models/ltx-2.5-latent-spatial-upscaler-x2-bf16-1.0.safetensors', 995778752, 'eb5a71fe4068ee87ccdb1c3aa635e547ca76bd2d30ae20ae889f2c325c0677e8'],
    },
  }),
  // FastWan is Wan 2.2 trained to finish in three rounds. The sigmas, the sizes and the 24 pictures a second are what it was trained with. Smaller videos are faster but look smeared.
  maker({
    id: 'titanium/FastWan2.2', name: 'FastWan 2.2', what: 'video', end: 'webm', steps: 3, rank: 1, needs: 12,
    about: 'Older and lighter. Videos of 5 seconds without sound, free to use for anything.',
    licence: ['Apache 2.0', 'https://huggingface.co/FastVideo/FastWan2.2-TI2V-5B-FullAttn-Diffusers'],
    args: ['-M', 'vid_gen', '--sampling-method', 'lcm', '--sigmas', '1,0.757,0.522,0', '--video-frames', '121', '--fps', '24', '--compression-quality', '75', '--vae-tiling', '--vae-tile-overlap', '0.25'],
    shapes: { square: [960, 960], wide: [1280, 704], tall: [704, 1280] },
    files: {
      '--diffusion-model': ['Green-Sky/FastWan2.2-TI2V-5B-FullAttn-GGUF/resolve/3e8fe5537b1200654868aa24ea8d0f4012fb3a1e/FastWan2.2-TI2V-5B-q8_0.gguf', 5412844128, 'b62f50ff87c4dfa2910c6883d45015e05b709366581698b302e259e7f25c9208'],
      '--t5xxl': ['city96/umt5-xxl-encoder-gguf/resolve/b535255bee98c2b0a59ea7c0ae2dcd0c6657b3b7/umt5-xxl-encoder-Q8_0.gguf', 6043068256, '2521d4de0bf9e1cc6549866463ceae85e4ec3239bc6063f7488810be39033bbc'],
      '--vae': ['QuantStack/Wan2.2-TI2V-5B-GGUF/resolve/57437632ddd08bdcbd1508c866aa22e126ed51d2/VAE/Wan2.2_VAE.safetensors', 1409400960, 'e40321bd36b9709991dae2530eb4ac303dd168276980d3e9bc4b6e2b75fed156'],
    },
  }),
];
