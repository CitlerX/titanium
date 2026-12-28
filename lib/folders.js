import { realpath, stat } from 'node:fs/promises';
import { dirname } from 'node:path';

// One folder can be written in many ways: short names, links, network addresses. So folders are compared by what they are.
async function idOf(p) {
  const { dev, ino } = await stat(p, { bigint: true });
  return ino ? `${dev} ${ino}` : (await realpath(p)).toLowerCase(); // some memory sticks give no number
}

// Whether `inner`, which must exist, is `outer` or lies somewhere below it.
export async function holds(outer, inner) {
  const wanted = await idOf(outer);
  for (let p = await realpath(inner); ; p = dirname(p)) {
    if (await idOf(p).catch(() => null) === wanted) return true;
    if (dirname(p) === p) return false;
  }
}
