import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { promisify } from 'node:util';
import { saveSetting, setting } from './db.js';
import { UserError } from './errors.js';

// Tailscale gives this computer an https address. Only the owner's own devices can reach it, unless the admin opens it to the internet.
// Titanium itself keeps listening on 127.0.0.1 only.
// Looked up each time, because people often install it while Titanium runs.
const program = () => process.env.TAILSCALE || ['C:\\Program Files\\Tailscale\\tailscale.exe', '/Applications/Tailscale.app/Contents/MacOS/Tailscale']
  .find(existsSync) || 'tailscale';
const tailscale = async (...args) => (await promisify(execFile)(program(), args, { windowsHide: true, timeout: 20_000 })).stdout;

export async function phoneStatus(port) {
  let status;
  let serve;
  try {
    status = JSON.parse(await tailscale('status', '--json'));
    serve = JSON.parse(await tailscale('serve', 'status', '--json')) ?? {};
  } catch (e) {
    return { state: e.code === 'ENOENT' ? 'missing' : 'stopped' }; // it is there, but does not answer as it should
  }
  if (status.BackendState !== 'Running') return { state: 'stopped' };
  const host = status.Self.DNSName.replace(/\.$/, '');
  // Tailscale may have been reset, or point to a port Titanium no longer uses.
  const target = serve.Web?.[`${host}:443`]?.Handlers?.['/']?.Proxy ?? '';
  if (setting('phoneHost') !== host || !target.endsWith(`:${port}`)) return { state: 'off', host };
  return { state: 'on', host, open: !!serve.AllowFunnel?.[`${host}:443`] };
}

// `serve` reaches the owner's own devices, `funnel` the whole internet.
// Until the owner allows it in their Tailscale account, the command prints a link and waits. Returns that link.
const publish = (command, port) => new Promise((resolve, reject) => {
  const proc = spawn(program(), [command, '--bg', String(port)], { windowsHide: true, timeout: 20_000 });
  let output = '';
  const read = (data) => {
    output += data;
    const link = /https:\/\/login\.tailscale\.com\/\S+(?=\s)/.exec(output)?.[0];
    if (link) { resolve(link); proc.kill(); }
  };
  proc.stdout.on('data', read);
  proc.stderr.on('data', read);
  proc.on('error', reject);
  proc.on('close', (code) => (code === 0 ? resolve() : reject(new UserError(502, `Tailscale answered: ${output.trim() || 'nothing'}`))));
});

export async function phoneOn(port, open) {
  const { state, host } = await phoneStatus(port);
  if (state === 'missing') throw new UserError(409, 'Install Tailscale on this computer first.');
  if (state === 'stopped') throw new UserError(409, 'Open Tailscale on this computer and connect first.');
  const link = await publish(open ? 'funnel' : 'serve', port);
  if (link) return { link };
  saveSetting('phoneHost', host);
  return {};
}

export async function phoneOff() {
  saveSetting('phoneHost', ''); // refuses the address even if the next line fails
  await tailscale('serve', '--https=443', 'off').catch((e) => {
    throw new UserError(502, `Titanium now refuses the address, but Tailscale could not remove it: ${e.stderr || e.message}`);
  });
}
