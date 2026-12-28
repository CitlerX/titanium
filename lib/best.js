import { all, run, setting } from './db.js';
import { engine } from './engine.js';
import { UserError } from './errors.js';
import { cards } from './hardware.js';
import { makers } from './images.js';
import { isOllama, listModels } from './models.js';
import { canSee, emptyOllama, loadedInOllama } from './ollama.js';

// Tries every model on this computer with the same task, and tells which one is best here.
export const TASKS = {
  picture: 'A photo of a small street café on a rainy evening. A chalkboard sign by the door says "Open until late". A person in a yellow raincoat holds a cup of coffee with both hands. Warm light from the windows is mirrored in the wet cobblestones.',
  video: 'A golden retriever runs along a beach at sunset and shakes water off its fur. Small waves roll in and wash over the sand. The camera follows beside the dog.',
  chat: 'Explain in about 150 words why the sky is blue and why sunsets are red.',
};
const PATIENCE = { picture: 60, video: 600 }; // seconds. A better looking model that needs longer is not worth the wait
const LIMIT = { picture: 15, video: 40, chat: 5 }; // minutes until a test gives up
const PLEASANT = 10; // tokens a second, about as fast as people read
const QUIET = 120_000; // how long nobody has asked anything before a test starts by itself

let now = null; // { id, step, abort }
let asked = performance.now();
let stopped = null; // the id of the test that a person stopped by using a model
const skipped = new Set(); // could not be tried for a reason that is not theirs, such as Ollama not running

const maker = (id) => makers.find((m) => m.id === id);
export const testing = () => now && { id: now.id, step: now.step };
export const interrupted = () => stopped;
export const results = () => Object.fromEntries(all('SELECT id, seconds, speed, memory, error, picked, sample IS NOT NULL AS shown FROM tests').map(({ id, ...r }) => [id, r]));

// A person always comes first: their question stops the test, which starts again later.
export function personFirst() {
  asked = performance.now();
  if (!now) return;
  stopped = now.id;
  now.abort.abort();
}

const time = (s) => (s < 90 ? `${Math.max(1, Math.round(s))} seconds` : `${Math.round(s / 60)} minutes`);

// `list` holds { id, name, ready, needs, rank, test } of one kind. `memory` is what the graphics card has, in GB.
// Gives { id, why, maybe }: `maybe` is a model that is not here yet and looks better by the rankings.
export function recommend(kind, list, memory) {
  const good = list.filter((m) => m.ready && m.test && !m.test.error);
  if (kind === 'chat') {
    // shortcut: size stands for how clever a model is, which is only roughly right; use public scores when the hub gives them.
    const fast = good.filter((m) => m.test.speed >= PLEASANT);
    const best = fast.length ? fast.reduce((a, b) => (b.size > a.size ? b : a)) : good.toSorted((a, b) => b.test.speed - a.test.speed)[0];
    return best && { id: best.id, why: `${fast.length ? 'The biggest one that is still fast here' : 'The fastest one here, though slow'}: ${Math.round(best.test.speed * 10) / 10} tokens a second.` };
  }
  const top = (some) => some.toSorted((a, b) => b.rank - a.rank)[0];
  const fits = list.filter((m) => !m.test?.error && m.needs * 0.9 <= memory); // a 16 GB card says a little less
  const quick = good.filter((m) => m.test.seconds <= PATIENCE[kind]);
  const picked = good.find((m) => m.test.picked);
  const best = picked ?? top(quick) ?? good.toSorted((a, b) => a.test.seconds - b.test.seconds)[0];
  if (!best) {
    const guess = top(fits) ?? list.filter((m) => !m.test?.error).toSorted((a, b) => a.needs - b.needs)[0];
    return guess && { id: guess.id, why: memory ? 'A guess from the memory of your graphics card. Nothing has been tried yet.' : 'The lightest one. Nothing has been tried yet.' };
  }
  const better = !picked && top(fits.filter((m) => !m.test && m.rank > best.rank));
  return { id: best.id, why: `${picked ? 'You liked it best' : quick.includes(best) ? 'The best looking one that is quick here' : 'The fastest one here, though slow'}: ${time(best.test.seconds)} for a ${kind}.`, ...(better && { maybe: better.id }) };
}

export function best() {
  const tests = results();
  const memory = (engine.gpus[0]?.memory ?? 0) / 2 ** 30;
  const of = (kind) => makers.filter((m) => m.what === kind).map((m) => ({ ...m, ready: m.status === 'ready', test: tests[m.id] }));
  return {
    picture: recommend('picture', of('picture'), memory),
    video: recommend('video', of('video'), memory),
    chat: recommend('chat', listModels().map((m) => ({ ...m, ready: m.status === 'ready', test: tests[m.id] })), memory),
  };
}

export const samples = (kind) => all('SELECT id, sample FROM tests WHERE sample IS NOT NULL').filter(({ id }) => maker(id)?.what === kind && maker(id).status === 'ready');

export function pick(id) {
  const chosen = maker(id);
  if (!chosen) throw new UserError(404, 'That model does not exist.');
  for (const m of makers) if (m.what === chosen.what) run('UPDATE tests SET picked = ? WHERE id = ?', Number(m.id === id), m.id);
}
export function unpick(kind) {
  for (const m of makers) if (m.what === kind) run('UPDATE tests SET picked = 0 WHERE id = ?', m.id);
}
export const forgetTest = (id) => run('DELETE FROM tests WHERE id = ?', id);

const usedMemory = async () => (await cards()).reduce((sum, c) => sum + c.used, 0);

async function tryMaker(m, signal) {
  let start;
  let before = 0;
  let most = 0;
  let watch;
  try {
    const sample = await engine.alone(() => m.make(TASKS[m.what], 'wide', {
      signal,
      onStep: (step) => { if (now) now.step = step; },
      before: async () => {
        await emptyOllama();
        before = await usedMemory();
        watch = setInterval(async () => {
          most = Math.max(most, await usedMemory());
          if (await loadedInOllama()) personFirst(); // another program asked Ollama, and the time would be wrong
        }, 1000);
        start = performance.now();
      },
    }), signal);
    return { seconds: (performance.now() - start) / 1000, memory: most > before ? most - before : null, sample };
  } finally {
    clearInterval(watch);
  }
}

// `complete` sends messages to a chat model, see main.js.
async function tryChat(id, complete, signal) {
  const asking = performance.now();
  const { answer, release, parts } = await complete(id, [{ role: 'user', content: TASKS.chat }], { thinking: 'off', max_tokens: 256 }, signal);
  try {
    if (!answer.ok) throw new UserError(502, `The model could not answer. ${(await answer.text()).slice(0, 200)}`);
    let first;
    let last;
    let pieces = 0;
    let exact = 0;
    for await (const part of parts(answer.body)) {
      if (part.tokens) exact = part.tokens;
      if (!part.text && !part.reasoning) continue;
      last = performance.now();
      first ??= last;
      pieces++;
    }
    if (pieces < 2) throw new UserError(502, 'The model gave no answer.');
    return { seconds: (first - asking) / 1000, speed: ((exact || pieces) - 1) / Math.max(0.001, (last - first) / 1000) };
  } finally {
    release();
  }
}

// Starts a test and returns at once.
export async function startTest(id, complete) {
  if (now) throw new UserError(409, 'Another test is running. Wait until it is done.');
  const m = maker(id);
  const kind = m?.what ?? 'chat';
  if ((m ?? listModels().find((l) => l.id === id))?.status !== 'ready') throw new UserError(409, 'Download the model first.');
  stopped = null;
  const abort = new AbortController();
  const mine = now = { id, step: 0, abort };
  try {
    if (!m && isOllama(id)) await canSee(id); // says so when Ollama is not running
    abort.signal.throwIfAborted();
  } catch (e) {
    now = null;
    throw e;
  }
  const patience = AbortSignal.timeout(LIMIT[kind] * 60_000);
  const signal = AbortSignal.any([abort.signal, patience]);
  mine.finished = (async () => {
    let result;
    try {
      result = await (m ? tryMaker(m, signal) : tryChat(id, complete, signal));
    } catch (e) {
      if (abort.signal.aborted) return;
      if (!(e instanceof UserError) && !patience.aborted) console.error(e);
      result = { error: patience.aborted ? `Too slow: it was not done after ${LIMIT[kind]} minutes.` : e instanceof UserError ? e.message : 'It did not work. The terminal running Titanium shows the details.' };
    } finally {
      now = null;
    }
    const { seconds = null, speed = null, memory = null, sample = null, error = null } = result;
    run('INSERT OR REPLACE INTO tests (id, seconds, speed, memory, sample, error, picked) VALUES (?, ?, ?, ?, ?, ?, 0)', id, seconds, speed, memory, sample, error);
  })();
  mine.finished.catch(console.error);
}

// Resolves when it has let go of the model.
export async function stopTest() {
  if (now) skipped.add(now.id); // or it would start again in two minutes
  now?.abort.abort();
  await now?.finished;
}

async function free() {
  if (engine.busy || engine.loading || engine.loaded || engine.drawing || performance.now() - asked < QUIET) return false;
  if (makers.some((m) => m.status === 'installing') || await loadedInOllama()) return false;
  // Games and other programs use the card too.
  return (await cards()).every((c) => (c.busy ?? 0) < 15 && (!c.total || c.used < c.total / 4));
}

// Tries new models while nobody uses the computer.
export function testWhenFree(complete) {
  setInterval(async () => {
    try {
      if (now || !setting('autoTest')) return;
      const tests = results();
      const next = [...makers, ...listModels()].find((m) => m.status === 'ready' && !tests[m.id] && !skipped.has(m.id));
      if (!next || !await free() || now) return;
      await startTest(next.id, complete).catch((e) => { skipped.add(next.id); throw e; });
    } catch (e) {
      if (!(e instanceof UserError)) console.error(e);
    }
  }, 30_000).unref();
}
