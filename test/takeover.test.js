import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { stopOlder } from '../lib/takeover.js';

const data = mkdtempSync(join(tmpdir(), 'titanium-port-'));
const started = [];
after(() => {
  for (const p of started) p.kill();
  try { rmSync(data, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* the system clears its temporary folder */ }
});

function start(port) {
  const proc = spawn(process.execPath, [join(import.meta.dirname, '..', 'server.js')], { env: { ...process.env, PORT: port, TITANIUM_DATA: data, TAILSCALE: 'none' } });
  started.push(proc);
  let log = '';
  for (const pipe of [proc.stdout, proc.stderr]) pipe.on('data', (d) => { log += d; });
  const ended = once(proc, 'exit');
  const running = new Promise((resolve) => { proc.stdout.on('data', () => { if (/is running at/.test(log)) resolve(true); }); ended.then(() => resolve(false)); });
  return { proc, ended, running, log: () => log };
}

test('a new Titanium takes over the port from an older one, but not from another program', async () => {
  const other = createServer((req, res) => res.end('{"hello":true}'));
  await new Promise((done) => other.listen(0, '127.0.0.1', done));
  const { port } = other.address();
  const refused = start(port);
  assert.equal(await refused.running, false);
  assert.match(refused.log(), /used by another program/);
  assert.equal(await (await fetch(`http://127.0.0.1:${port}`)).text(), '{"hello":true}');
  other.closeAllConnections();
  await new Promise((done) => other.close(done));

  const older = start(port);
  assert.equal(await older.running, true, older.log());
  const newer = start(port);
  assert.equal(await newer.running, true, newer.log());
  await older.ended;
  assert.equal(newer.proc.exitCode, null);
  assert.equal((await (await fetch(`http://127.0.0.1:${port}/api/setup`)).json()).firstRun, true);
});

// On other systems the older Titanium gets a signal and stops its model itself.
test('programs that the older Titanium started stop with it, so the graphics card is free', { skip: process.platform !== 'win32' }, async () => {
  const older = spawn(process.execPath, ['-e', `
    const child = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    const server = require('node:http').createServer((req, res) => res.end('{"firstRun":false}')).listen(0, '127.0.0.1', () => console.log(server.address().port + ' ' + child.pid));`]);
  started.push(older);
  const [port, child] = String((await once(older.stdout, 'data'))[0]).trim().split(' ').map(Number);
  process.kill(child, 0); // throws when it does not run
  const ended = once(older, 'exit');
  assert.equal(await stopOlder(port), true);
  await ended;
  for (let i = 0; i < 40; i++) {
    try { process.kill(child, 0); } catch { return; }
    await new Promise((done) => setTimeout(done, 50));
  }
  process.kill(child);
  assert.fail('the child is still running');
});
