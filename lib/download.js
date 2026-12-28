import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, readdirSync, statSync } from 'node:fs';
import { mkdir, rename, rm, statfs } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { UserError } from './errors.js';

export const sizeOf = (path) => statSync(path, { throwIfNoEntry: false })?.size ?? 0;

export function findProgram(dir, name) {
  if (!existsSync(dir)) return;
  const file = process.platform === 'win32' ? `${name}.exe` : name;
  const hit = readdirSync(dir, { recursive: true }).find((p) => p.split(/[\\/]/).pop() === file);
  return hit && join(dir, hit);
}

// Unpacks beside `dir` and moves it there at the end, so a half unpacked program never looks installed.
export async function extract(archive, dir) {
  const fresh = `${dir}.new`;
  await rm(fresh, { recursive: true, force: true });
  await mkdir(fresh, { recursive: true });
  // Full path on Windows: a Git or MSYS tar earlier in PATH cannot read zip files.
  const tar = process.platform === 'win32' ? join(process.env.SystemRoot, 'System32', 'tar.exe') : 'tar';
  // tar on Linux cannot read zip files at all.
  const zip = process.platform === 'linux' && archive.endsWith('.zip');
  await promisify(execFile)(...(zip ? ['unzip', ['-qo', archive, '-d', fresh]] : [tar, ['-xf', archive, '-C', fresh]]), { windowsHide: true }).catch((e) => {
    throw e.code === 'ENOENT' ? new UserError(500, `Titanium needs the program ${zip ? 'unzip' : 'tar'} to unpack this. Install it, then try again.`) : e;
  });
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  for (let tries = 1; ; tries++) {
    try { return await rename(fresh, dir); } catch (e) { if (tries === 10) throw e; }
    await sleep(500); // a virus scanner can hold new files for a moment
  }
}

// `left` tells how many bytes a download still needs. Downloads that run at the same time count too.
const claims = new Set();
export async function claimSpace(dir, left) {
  const disk = await statfs(dir);
  const short = left() + [...claims].reduce((sum, other) => sum + other(), 0) + 1e9 - disk.bavail * disk.bsize; // 1 GB stays free for everything else
  if (short > 0) throw new UserError(507, `There is not enough free disk space. Free ${(short / 1e9).toFixed(1)} GB more, then try again.`);
  claims.add(left);
  return () => claims.delete(left);
}

async function sha256(path, signal) {
  const hash = createHash('sha256');
  await pipeline(createReadStream(path, { highWaterMark: 1 << 20 }), hash, { signal });
  return hash.digest('hex');
}

// Node's fetch uses HTTP/2 with a small window, which holds a download from Hugging Face at about 40 Mbit/s.
// This uses HTTP/1.1, which fills the line.
async function open(url, headers, signal) {
  for (let hop = 0; hop < 10; hop++) {
    const res = await new Promise((resolve, reject) => {
      const req = (url.startsWith('https:') ? https : http).get(url, { headers, signal, timeout: 60_000 }, resolve);
      req.on('error', reject);
      req.on('timeout', () => req.destroy(new Error('The download server stopped sending.')));
    });
    if (![301, 302, 303, 307, 308].includes(res.statusCode)) return res;
    res.resume();
    const next = new URL(res.headers.location, url);
    if (next.origin !== new URL(url).origin) { // the Hugging Face token stays with Hugging Face
      headers = { ...headers };
      delete headers.authorization;
    }
    url = next.href;
  }
  throw new Error('The download server redirects in circles.');
}

// Downloads to `dest`.part and resumes from there, so a pause or a lost connection costs nothing.
export async function download(url, dest, { size, sha256: expected, headers, signal, onProgress, retryMs = 1000 }) {
  if (sizeOf(dest) === size) return onProgress(size);
  const part = `${dest}.part`;
  let got = false; // something arrived, so the address works and a lost connection is worth waiting for
  for (let failed = 0; sizeOf(part) < size;) {
    const start = sizeOf(part);
    let done = start;
    try {
      const res = await open(url, { ...headers, ...(start && { range: `bytes=${start}-` }) }, signal);
      const status = res.statusCode;
      if (status >= 300) res.destroy();
      if (status === 401 || status === 403) {
        throw new UserError(502, headers ? 'This model needs approval on Hugging Face. Accept its terms there, then start Titanium with HF_TOKEN set.'
          : `The download server refused (${status}). A company or school network may block it.`);
      }
      if (status === 404 || status === 416) throw new UserError(502, `The download server answered ${status}. The file was changed or removed. Try again.`);
      if (status >= 400 && status < 500 && status !== 429 && status !== 408) throw new UserError(502, `The download server answered ${status}.`);
      if (status >= 300) throw new Error(`The download server answered ${status}.`);
      const resumed = status === 206;
      if (!resumed) done = 0;
      await pipeline(res, async function* (source) {
        for await (const chunk of source) {
          done += chunk.length;
          if (done > size) throw new UserError(502, 'The download server sent another file than expected.');
          onProgress(done);
          yield chunk;
        }
      }, createWriteStream(part, { flags: resumed ? 'a' : 'w' }), { signal });
      if (done < size) throw new Error('The connection closed early.');
    } catch (e) {
      // e.syscall === 'write' is the disk (full, read-only): retrying cannot help.
      if (e.code === 'ENOSPC') throw new UserError(507, 'The disk is full. Free some space, then try again.');
      if (signal?.aborted || e instanceof UserError || e.syscall === 'write') throw e;
      if (done > start) { failed = 0; got = true; }
      if (++failed > (got ? 20 : 5)) throw new UserError(502, `The download stopped: ${e.cause?.message ?? e.message} Resume to try again.`);
      await sleep(retryMs * Math.min(60, 2 ** failed), null, { signal });
    }
  }
  if (await sha256(part, signal) !== expected) {
    await rm(part);
    throw new UserError(502, 'The downloaded file was damaged and has been removed. Download it again.');
  }
  await rename(part, dest);
}
