import { spawn } from 'node:child_process';
import { mkdir, rm } from 'node:fs/promises';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import { LANGUAGES } from '../public/params.js';
import { DATA } from './db.js';
import { claimSpace, download, extract, findProgram, sizeOf } from './download.js';
import { UserError } from './errors.js';

// Turns speech into text with whisper.cpp, on this computer only.
// Pinned with checksums from the whisper.cpp release page and Hugging Face. To upgrade, change the build and all three columns.
// shortcut: runs on the processor, about 5 seconds for a short sentence; add the CUDA build (740 MB) if that is too slow.
const BUILD = 'b5907';
const ASSETS = {
  'win32-x64': ['whisper-bin-x64.zip', 9168428, 'ecca07b277d943e9b9f4712856a144b857271a6b333104e511e1988e80db582b'],
  'win32-arm64': ['whisper-bin-win-cpu-arm64.zip', 4379517, '4e522946827dcbc517d3cd7ee8d6cfe760e8143076924ac8513622694aa3ccfd'],
  'linux-x64': ['whisper-bin-ubuntu-x64.tar.gz', 10413708, 'a6199027fe5b4239c84171d2bca4c0ff44ec86a515494d5a39b237b212d429bd'],
  'linux-arm64': ['whisper-bin-ubuntu-arm64.tar.gz', 4623550, 'da2e86ac058e1db0281167355428665b82c0d92e4506d186a3894bec55ceefef'],
};
const MODEL = ['ggml-large-v3-turbo-q5_0.bin', 574041195, '394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2'];
const DIR = join(DATA, 'whisper', BUILD);
const model = join(DATA, 'whisper', MODEL[0]);
const asset = ASSETS[`${process.platform}-${process.arch}`];
const mac = process.platform === 'darwin';
// There is no ready-made Whisper for Macs, but Homebrew has one. Its folder is not in the PATH of a program started from the Finder.
const fromHomebrew = () => mac && ['/opt/homebrew/bin/whisper-cli', '/usr/local/bin/whisper-cli'].find((p) => sizeOf(p));
const program = () => process.env.WHISPER_CLI || findProgram(DIR, 'whisper-cli') || fromHomebrew();

const RATE = 16000; // samples per second, 16-bit mono
export const MAX_BYTES = 5 * 60 * RATE * 2;

export function wav(pcm) {
  const head = Buffer.alloc(44);
  head.write('RIFF', 0);
  head.writeUInt32LE(36 + pcm.length, 4);
  head.write('WAVEfmt ', 8);
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20); // PCM
  head.writeUInt16LE(1, 22); // mono
  head.writeUInt32LE(RATE, 24);
  head.writeUInt32LE(RATE * 2, 28);
  head.writeUInt16LE(2, 32);
  head.writeUInt16LE(16, 34);
  head.write('data', 36);
  head.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([head, pcm]);
}

// Whisper invents sentences when nobody speaks, so quiet recordings never reach it.
// shortcut: judges by loudness only, so loud noise still passes; add whisper.cpp's voice detection model if that bites.
export function isQuiet(pcm) {
  const step = RATE / 10; // the loudest tenth of a second decides
  for (let start = 0; start + step * 2 <= pcm.length; start += step * 2) {
    let sum = 0;
    for (let i = start; i < start + step * 2; i += 2) sum += pcm.readInt16LE(i) ** 2;
    if (Math.sqrt(sum / step) > 200) return false;
  }
  return true;
}

// The main language of the country this computer is set to, such as Danish for en-DK.
export function localLanguage(locale = Intl.DateTimeFormat().resolvedOptions().locale) {
  const { language, region } = new Intl.Locale(locale);
  const local = (region ? new Intl.Locale('und', { region }).maximize().language : language).replace(/^n[bn]$/, 'no');
  return Object.hasOwn(LANGUAGES, local) ? local : 'auto';
}

let turn = Promise.resolve();

export const speech = {
  status: program() && sizeOf(model) === MODEL[1] ? 'ready' : 'missing', // missing, installing, ready
  done: 0,
  total: (asset?.[1] ?? 0) + MODEL[1],
  error: null,

  async install() {
    if (speech.status !== 'missing') return;
    if (!asset && !program()) throw new UserError(501, mac ? 'On a Mac, Whisper comes from Homebrew (https://brew.sh). Open Terminal, run: brew install whisper-cpp. Then press the button here again.'
      : 'There is no ready-made Whisper for this computer. Build whisper.cpp and set WHISPER_CLI to its whisper-cli.');
    Object.assign(speech, { status: 'installing', error: null, done: 0 });
    const [name, size, sha256] = asset ?? ['', 0];
    const archive = join(DATA, 'whisper', name);
    let release;
    try {
      await mkdir(join(DATA, 'whisper'), { recursive: true });
      release = await claimSpace(DATA, () => MODEL[1] - (sizeOf(model) || sizeOf(`${model}.part`)));
      if (!program()) {
        await download(`https://github.com/ggml-org/whisper.cpp/releases/download/${BUILD}/${name}`, archive,
          { size, sha256, onProgress: (done) => { speech.done = done; } });
        await extract(archive, DIR);
        await rm(archive);
        if (!program()) throw new Error('whisper-cli is missing from the archive.');
      }
      await download(`https://huggingface.co/ggerganov/whisper.cpp/resolve/main/${MODEL[0]}`, model,
        { size: MODEL[1], sha256: MODEL[2], onProgress: (done) => { speech.done = size + done; } });
      speech.status = 'ready';
    } catch (e) {
      console.error(e);
      Object.assign(speech, { status: 'missing', error: `Speech to text was not installed. ${e.message}` });
    } finally {
      release?.();
    }
  },

  // `pcm` is 16-bit mono sound at 16 kHz. Recordings wait for each other, because each one uses half the processor.
  async hear(pcm, language, signal) {
    if (speech.status !== 'ready') throw new UserError(409, 'Speech to text is not installed yet. The admin can install it in Settings, under Audio.');
    if (!Object.hasOwn(LANGUAGES, language)) throw new UserError(400, 'Choose a language from the list.');
    if (isQuiet(pcm)) return '';
    const mine = turn.then(() => { signal.throwIfAborted(); return run(pcm, language, signal); });
    turn = mine.catch(() => {});
    return mine;
  },
};

const run = (pcm, language, signal) => new Promise((resolve, reject) => {
  const cores = availableParallelism();
  // Whisper always listens to 30 seconds (1500 steps). Short recordings get a shorter window, which takes half
  // the time. With less room than this it sometimes repeats the last words.
  const steps = Math.ceil(pcm.length / 2 / RATE * 50) + 256;
  const proc = spawn(program(), ['-m', model, '-f', '-', '-otxt', '-l', language, '-np', '-nt', // without -otxt it hides text from piped sound
    '-t', String(Math.min(cores, Math.max(4, cores >> 1))), '-ac', String(steps < 1500 ? Math.max(768, steps) : 0)], { signal, windowsHide: true });
  let text = '';
  let log = '';
  proc.stdout.setEncoding('utf8').on('data', (d) => { text += d; });
  proc.stderr.setEncoding('utf8').on('data', (d) => { log = (log + d).slice(-4000); });
  proc.on('error', reject);
  proc.on('close', (code) => {
    if (code === 0) return resolve(text.trim().replace(/\s+/g, ' '));
    console.error(`whisper-cli stopped with ${code}:\n${log}`);
    reject(new UserError(500, 'The recording could not be turned into text. The terminal running Titanium shows the details.'));
  });
  proc.stdin.on('error', () => {}); // it stopped early; 'close' reports why
  proc.stdin.end(wav(pcm));
});
