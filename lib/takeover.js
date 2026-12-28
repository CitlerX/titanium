import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';

const windows = process.platform === 'win32';
const system = (name) => join(process.env.SystemRoot ?? '', 'System32', `${name}.exe`);
const read = async (program, args) => (await promisify(execFile)(program, args, { windowsHide: true, timeout: 15_000 })).stdout;

// Only another Titanium may be stopped, never a different program that happens to use the port.
async function isTitanium(port) {
  const res = await fetch(`http://127.0.0.1:${port}/api/setup`, { signal: AbortSignal.timeout(5000) });
  return typeof (await res.json()).firstRun === 'boolean';
}

async function listener(port) {
  if (!windows) return Number((await read('lsof', ['-nP', '-t', `-iTCP@127.0.0.1:${port}`, '-sTCP:LISTEN'])).split('\n')[0]);
  const lines = (await read(system('netstat'), ['-ano', '-p', 'TCP'])).split('\n');
  return Number(lines.map((l) => l.trim().split(/\s+/)).find(([, here, there]) => here === `127.0.0.1:${port}` && there === '0.0.0.0:0')?.at(-1));
}

// The port can also be a tunnel to a Titanium elsewhere. Then the program behind it is not Node.
const isNode = async (pid) => /\bnode\b/i.test(await (windows ? read(system('tasklist'), ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH']) : read('ps', ['-o', 'comm=', '-p', String(pid)])));

// Stops the Titanium that already uses this port. Gives false when there is none, or it could not be stopped.
export async function stopOlder(port) {
  try {
    if (!await isTitanium(port)) return false;
    const pid = await listener(port);
    if (!pid || pid === process.pid || !await isNode(pid)) return false;
    if (windows) await read(system('taskkill'), ['/T', '/F', '/PID', String(pid)]); // with the model it has loaded
    else process.kill(pid);
    return true;
  } catch {
    return false;
  }
}
