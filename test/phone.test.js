import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

test('Tailscale is found when it is installed later, and one that does not answer is not called missing', async () => {
  const data = mkdtempSync(join(tmpdir(), 'titanium-phone-'));
  process.env.TITANIUM_DATA = data;
  process.env.TAILSCALE = join(data, 'none');
  const { phoneStatus } = await import('../lib/phone.js');
  assert.deepEqual(await phoneStatus(), { state: 'missing' });
  process.env.TAILSCALE = process.execPath; // a program that is there, but fails
  assert.deepEqual(await phoneStatus(), { state: 'stopped' });
});
