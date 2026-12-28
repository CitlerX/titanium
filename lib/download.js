import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, readdirSync, statSync } from 'node:fs';
import { rename, rm } from 'node:fs/promises';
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

export async function extract(archive, dir) {
  // Full path on Windows: a Git or MSYS tar earlier in PATH cannot read zip files.
  const tar = process.platform === 'win32' ? join(process.env.SystemRoot, 'System32', 'tar.exe') : 'tar';
  // tar on Linux cannot read zip files at all.
  const zip = process.platform === 'linux' && archive.endsWith('.zip');
  await promisify(execFile)(...(zip ? ['unzip', ['-qo', archive, '-d', dir]] : [tar, ['-xf', archive, '-C', dir]]), { windowsHide: true });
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
  for (let failed = 0; sizeOf(part) < size;) {
    const start = sizeOf(part);
    let done = start;
    try {
      const res = await open(url, { ...headers, ...(start && { range: `bytes=${start}-` }) }, signal);
      const status = res.statusCode;
      if (status >= 300) res.destroy();
      if (status === 401 || status === 403) {
        throw new UserError(502, 'This model needs approval on Hugging Face. Accept its terms there, then start Titanium with HF_TOKEN set.');
      }
      if (status >= 400 && status < 500 && status !== 429) throw new UserError(502, `The download server answered ${status}.`);
      if (status >= 300) throw new Error(`The download server answered ${status}.`);
      const resumed = status === 206;
      if (!resumed) done = 0;
      await pipeline(res, async function* (source) {
        for await (const chunk of source) {
          done += chunk.length;
          onProgress(done);
          yield chunk;
        }
      }, createWriteStream(part, { flags: resumed ? 'a' : 'w' }), { signal });
      if (done < size) throw new Error('The connection closed early.');
    } catch (e) {
      // e.syscall === 'write' is the disk (full, read-only): retrying cannot help.
      if (signal?.aborted || e instanceof UserError || e.syscall === 'write') throw e;
      if (done > start) failed = 0;
      if (++failed > 5) throw new UserError(502, `The download stopped: ${e.cause?.message ?? e.message} Resume to try again.`);
      await sleep(retryMs * 2 ** failed, null, { signal });
    }
  }
  if (await sha256(part, signal) !== expected) {
    await rm(part);
    throw new UserError(502, 'The downloaded file was damaged and has been removed. Download it again.');
  }
  await rename(part, dest);
}
