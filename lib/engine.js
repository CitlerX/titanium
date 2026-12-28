import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { mkdir, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { colibriCommand } from './colibri.js';
import { DATA, setting } from './db.js';
import { download, extract, findProgram } from './download.js';
import { UserError } from './errors.js';
import { cards } from './hardware.js';

// Pinned with checksums from the llama.cpp release page. To upgrade, change the build and all three columns.
// shortcut: Vulkan runs on NVIDIA, AMD and Intel with one small file; add the CUDA build if prompt speed on NVIDIA matters.
const BUILD = 'b13368';
const ASSETS = {
  'win32-x64': ['win-vulkan-x64.zip', 30696248, '77549767d85ad0fa04d8c5823394baad7b24ee032e2f444b065c65d51e125a07'],
  'win32-arm64': ['win-vulkan-arm64.zip', 18888251, '2ec662c8493b390b331fd7ac5162a7841f8c41555422f30767326817c0947400'],
  'linux-x64': ['ubuntu-vulkan-x64.tar.gz', 29003767, 'cf3808175fe69d93f2b5283a9585638603cb61a7b4e6bb7e03fc2f8994ebddd5'],
  'linux-arm64': ['ubuntu-vulkan-arm64.tar.gz', 24392530, 'fc115b1915440b027e787cbeb323afca71c79f461ac3e264f0df744b0c4f31be'],
  'darwin-arm64': ['macos-arm64.tar.gz', 17629551, '615d610946ca893197d29d6fe4fced29db4a65aafc06c6883617902cdf8b066c'],
};
const DIR = join(DATA, 'engine', BUILD);
const exec = promisify(execFile);

const findServer = () => process.env.LLAMA_SERVER || findProgram(DIR, 'llama-server');

async function freePort() {
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  probe.close();
  await once(probe, 'close');
  return port;
}

const key = randomBytes(24).toString('hex'); // keeps other local programs and web pages out of llama-server
const bus = new EventEmitter().setMaxListeners(0);
let child, url, idleTimer;
let active = 0;
let context; // of the loaded model
let turn = Promise.resolve();

async function start(id, file, eyes, signal) {
  const port = await freePort();
  context = setting('context');
  if (!engine.gpus.length) await engine.detectGpus(); // the check at startup may still be running, or have failed
  const big = await colibriCommand(id, file, engine.gpus, context, port, key);
  const bin = big?.bin ?? findServer();
  if (!bin) throw new UserError(409, 'The engine is not installed yet. Install it on the Models page.');
  let proc;
  try {
    proc = spawn(bin, big?.args ?? ['-m', file, '--host', '127.0.0.1', '--port', String(port), '-c', String(context), '--jinja', ...(eyes ? ['--mmproj', eyes] : [])], {
      env: { ...process.env, LLAMA_API_KEY: key, ...big?.env }, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true,
    });
  } catch (e) { // a damaged file cannot start at all
    console.error(e);
    if (big || process.env.LLAMA_SERVER) throw new UserError(500, `The model could not be loaded. ${e.message}`);
    Object.assign(engine, { status: 'missing', error: 'The engine is damaged. Install it again.' });
    throw new UserError(500, 'The engine is damaged. Install it again on the Models page.');
  }
  child = proc;
  engine.loading = id;
  let log = '';
  let ended = false;
  proc.stderr.on('data', (d) => { log = (log + d).slice(-4000); });
  const end = () => {
    ended = true;
    if (child === proc) {
      child = undefined;
      engine.loaded = engine.loading = null;
    }
    bus.emit('ended', proc);
  };
  proc.on('error', (e) => { log += `error: ${e.message}`; end(); });
  proc.on('exit', end);
  url = `http://127.0.0.1:${port}`;
  while (!ended) {
    if (signal?.aborted) proc.kill(); // nobody waits for it any more
    const res = await fetch(`${url}/health`, { signal: AbortSignal.timeout(5000) }).catch(() => null);
    if (res?.ok) {
      const props = await fetch(`${url}/props`, { headers: { authorization: `Bearer ${key}` } }).then((r) => r.json()).catch(() => ({}));
      if (ended) break;
      engine.caps = big?.caps ?? props.chat_template_caps ?? {};
      engine.loading = null;
      engine.loaded = id;
      return;
    }
    await sleep(150);
  }
  engine.loading = null;
  signal?.throwIfAborted();
  console.error(`The engine stopped while loading ${id}:\n${log}`);
  const reason = log.split('\n').findLast((l) => /error|failed/i.test(l))?.trim();
  throw new UserError(500, `The model could not be loaded. ${reason ?? 'It was stopped.'}`);
}

export const engine = {
  status: findServer() ? 'ready' : 'missing', // missing, installing, ready
  done: 0,
  total: ASSETS[`${process.platform}-${process.arch}`]?.[1] ?? 0,
  error: null,
  loaded: null,
  loading: null,
  gpus: [],
  drawing: false, // a picture or a video has the graphics card
  get busy() { return active > 0; },
  caps: {}, // what the loaded model's chat template understands

  async detectGpus() {
    const bin = findServer();
    if (!bin) { // still tells which models fit
      engine.gpus = (await cards()).filter((c) => c.total).map(({ name, total }) => ({ name, memory: total }));
      return;
    }
    try {
      const { stdout, stderr } = await exec(bin, ['--list-devices'], { windowsHide: true, timeout: 30_000 });
      engine.gpus = [...`${stdout}\n${stderr}`.matchAll(/^\s+\w+: (.+) \((\d+) MiB, \d+ MiB free\)/gm)]
        .map(([, name, mib]) => ({ name, memory: mib * 2 ** 20 }));
    } catch (e) {
      console.error('Could not list GPUs:', e.message);
    }
  },

  async install() {
    if (engine.status !== 'missing') return;
    const asset = ASSETS[`${process.platform}-${process.arch}`];
    if (!asset) throw new UserError(501, 'There is no ready-made engine for this computer. Build llama.cpp and set LLAMA_SERVER to its llama-server.');
    const [name, size, sha256] = asset;
    Object.assign(engine, { status: 'installing', error: null, done: 0 });
    const archive = join(DATA, 'engine', name);
    try {
      await mkdir(DIR, { recursive: true });
      await download(`https://github.com/ggml-org/llama.cpp/releases/download/${BUILD}/llama-${BUILD}-bin-${name}`, archive,
        { size, sha256, onProgress: (done) => { engine.done = done; } });
      await extract(archive, DIR);
      await rm(archive);
      if (!findServer()) throw new Error('llama-server is missing from the archive.');
      await engine.detectGpus();
      engine.status = 'ready';
    } catch (e) {
      console.error(e);
      await rm(DIR, { recursive: true, force: true });
      Object.assign(engine, { status: 'missing', error: `The engine was not installed. ${e.message}` });
    }
  },

  // Loads the model if needed. Requests for another model wait until running answers are finished.
  async acquire(id, file, eyes, signal) {
    const mine = turn.then(async () => {
      signal?.throwIfAborted();
      if (engine.loaded !== id || context !== setting('context')) {
        while (active) await once(bus, 'released');
        signal?.throwIfAborted();
        await engine.unload();
        await start(id, file, eyes, signal);
      }
      active++;
      clearTimeout(idleTimer);
    });
    turn = mine.catch(() => {});
    await mine;
    let released = false;
    return {
      url,
      key,
      caps: engine.caps,
      release() {
        if (released) return;
        released = true;
        bus.emit('released', --active);
        const minutes = setting('keepMinutes');
        if (!active && minutes) idleTimer = setTimeout(engine.unload, minutes * 60_000).unref();
      },
    };
  },

  // Runs `job` with no model of our own in memory. Later questions wait until it is done.
  alone(job, signal) {
    const mine = turn.then(async () => {
      signal.throwIfAborted();
      while (active) await once(bus, 'released');
      signal.throwIfAborted();
      await engine.unload();
      engine.drawing = true;
      try { return await job(); } finally {
        engine.drawing = false;
        bus.emit('drawn');
      }
    });
    turn = mine.catch(() => {});
    return mine;
  },

  // Frees graphics memory for another program, unless a model is answering or loading.
  async makeRoom(signal) {
    while (engine.drawing) await once(bus, 'drawn', { signal });
    if (!active && !engine.loading) await engine.unload();
  },

  async unload() {
    clearTimeout(idleTimer);
    const proc = child;
    if (!proc) return;
    engine.loaded = null; // new requests must not pick a process that is on its way out
    const gone = new Promise((resolve) => {
      bus.on('ended', function check(p) {
        if (p === proc) { bus.off('ended', check); resolve(); }
      });
    });
    proc.kill();
    await gone;
  },
};

engine.detectGpus();
// shortcut: a hard kill of Titanium on Windows leaves llama-server running; use a job object if that bites.
process.on('exit', () => child?.kill());
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => process.exit());
