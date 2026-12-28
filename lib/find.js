import { once } from 'node:events';
import { Worker } from 'node:worker_threads';

// A regular expression from a model can keep Node busy for ever, so it runs in a worker that can be stopped.
const WORKER = `const { parentPort, workerData } = require('node:worker_threads');
  const wanted = new RegExp(workerData, 'i');
  parentPort.on('message', (lines) => parentPort.postMessage(lines.flatMap((line, i) => (wanted.test(line) ? [i] : []))));`;

// Gives a function that finds the numbers of the lines that fit. Call stop() at the end.
export function lineFinder(words, regex, signal, limit = 5000) {
  if (!regex) {
    const low = words.toLowerCase();
    return { find: (lines) => lines.flatMap((line, i) => (line.toLowerCase().includes(low) ? [i] : [])), stop() {} };
  }
  try { new RegExp(words, 'i'); } catch (e) { throw new Error(`${e.message}. Correct it, or leave out regex to find exact words.`); }
  const worker = new Worker(WORKER, { eval: true, workerData: words });
  worker.on('error', () => {}); // once() tells about it
  return {
    async find(lines) {
      const late = AbortSignal.timeout(limit);
      const answer = once(worker, 'message', { signal: AbortSignal.any([signal, late]) });
      worker.postMessage(lines);
      try { return (await answer)[0]; } catch (e) {
        signal.throwIfAborted();
        throw late.aborted ? new Error('That regular expression takes too long. Make it simpler, or find exact words.') : e;
      }
    },
    stop: () => worker.terminate(),
  };
}

// The found lines as file:12: text, with the lines around them as file-13- text.
export function showLines(file, lines, hits, around) {
  if (!around) return hits.map((i) => `${file}:${i + 1}: ${lines[i].trim().slice(0, 200)}`);
  const found = new Set(hits);
  const shown = new Set(hits.flatMap((i) => Array.from({ length: 2 * around + 1 }, (_, k) => i - around + k)));
  let before = -1;
  return [...shown].filter((i) => i >= 0 && i < lines.length).sort((a, b) => a - b).flatMap((i) => {
    const sign = found.has(i) ? ':' : '-';
    const gap = i > before + 1 ? ['--'] : [];
    before = i;
    return [...gap, `${file}${sign}${i + 1}${sign} ${lines[i].trimEnd().slice(0, 200)}`];
  });
}
