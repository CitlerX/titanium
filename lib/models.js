import { mkdir, rm, statfs } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { canStream, fromDisk } from './colibri.js';
import { DATA, all, get, run } from './db.js';
import { download, sizeOf } from './download.js';
import { engine } from './engine.js';
import { UserError } from './errors.js';

const HUB = process.env.HF_ENDPOINT || 'https://huggingface.co';
const headers = process.env.HF_TOKEN ? { authorization: `Bearer ${process.env.HF_TOKEN}` } : {};
const CHAT_KINDS = new Set(['text-generation', 'image-text-to-text', 'any-to-any', undefined]);
const NOT_CHAT = /embed|rerank|[-_]asr|[-_]tts|models-moved/i; // many repos have no kind set

async function hub(path) {
  let res;
  try {
    res = await fetch(`${HUB}/api/models${path}`, { headers, signal: AbortSignal.timeout(20_000) });
  } catch {
    throw new UserError(502, 'Could not reach Hugging Face. Check your internet connection.');
  }
  if (res.status === 401 || res.status === 404) throw new UserError(404, 'Hugging Face has no public model with that name.');
  if (!res.ok) throw new UserError(502, `Hugging Face answered ${res.status}. Try again in a moment.`);
  return res.json();
}

export async function search(query) {
  // With no query, show ggml-org: conversions published by the people behind the engine.
  const params = new URLSearchParams({ filter: 'gguf', sort: 'downloads', limit: 60, ...(query ? { search: query } : { author: 'ggml-org' }) });
  return (await hub(`?${params}`))
    .filter((m) => CHAT_KINDS.has(m.pipeline_tag) && !NOT_CHAT.test(m.id))
    .slice(0, 30)
    .map((m) => ({ repo: m.id, downloads: m.downloads, likes: m.likes }));
}

// Calibration data, draft heads and projectors sit beside a model but cannot chat on their own.
// A projector turns a picture into something the model can read, so it is downloaded with every version.
const PROJECTOR = /mmproj/i;
// shortcut: takes one projector per repo; match the names if a repo with several models gets the wrong one.
function projectorIn(tree) {
  const rank = ({ path }) => path.split('/').length * 10 + [/[-_.]f16\./i, /bf16/i, /q8/i, /./].findIndex((kind) => kind.test(basename(path)));
  return tree.filter((f) => f.lfs && PROJECTOR.test(basename(f.path)) && /\.gguf$/i.test(f.path)).sort((a, b) => rank(a) - rank(b))[0];
}
const HELPER = /mmproj|imatrix|^(mtp|eagle\d*|dspark|dflash|draft)[-_.]/i;

// One variant is one quantization: a single file, or all parts of a split one.
export function groupVariants(repo, tree) {
  const groups = new Map();
  for (const f of tree) {
    const name = basename(f.path);
    if (!f.lfs || !/\.gguf$/i.test(name) || HELPER.test(name)) continue;
    const stem = f.path.replace(/(-\d{5}-of-\d{5})?\.gguf$/i, '');
    if (!groups.has(stem)) groups.set(stem, []);
    groups.get(stem).push(f);
  }
  const eyes = projectorIn(tree);
  const variants = [...groups].map(([stem, parts]) => {
    const name = basename(stem);
    // The model comes first: modelFile() starts the first file.
    const files = [...parts.sort((a, b) => (a.path < b.path ? -1 : 1)), ...(eyes ? [eyes] : [])]
      .map((f) => ({ path: f.path, size: f.size, sha256: f.lfs.oid }));
    return {
      name,
      label: /(?:^|[-_.])((?:UD-)?(?:I?Q\d\w*|TQ\d\w*|BF16|F16|F32|MXFP4\w*))$/i.exec(name)?.[1] ?? name,
      size: files.reduce((sum, f) => sum + f.size, 0),
      files,
    };
  });
  for (const v of variants) {
    const clash = variants.some((o) => o !== v && o.label === v.label);
    v.id = `${repo}:${clash ? v.name : v.label}`;
  }
  return variants.sort((a, b) => a.size - b.size);
}

export async function variantsOf(repo) {
  if (!/^[\w-][\w.-]*\/[\w-][\w.-]*$/.test(repo)) throw new UserError(400, 'That is not a Hugging Face model name.');
  return groupVariants(repo, await hub(`/${repo}/tree/main?recursive=true`));
}

// Whether colibrì can run this model from the disk when it is bigger than memory.
export const streams = async (repo) => canStream((await hub(`/${repo}`).catch(() => ({}))).gguf?.architecture);

const jobs = new Map(); // model id -> { abort, finished, done, verifying }
run(`UPDATE models SET status = 'paused' WHERE status = 'downloading'`);

const folder = (id) => join(DATA, 'models', id.replace(/[^\w.-]/g, '--'));
const fileIn = (id, f) => join(folder(id), basename(f.path));
const row = (id) => {
  const model = get('SELECT * FROM models WHERE id = ?', id);
  if (!model) throw new UserError(404, 'That model is not on this computer.');
  return { ...model, files: JSON.parse(model.files) };
};
const bytesOnDisk = (model) => model.files.reduce((sum, f) => {
  const path = fileIn(model.id, f);
  return sum + (sizeOf(path) || sizeOf(`${path}.part`));
}, 0);

export const isOllama = (id) => get('SELECT repo FROM models WHERE id = ?', String(id))?.repo === 'ollama';

export const listModels = () => all('SELECT * FROM models ORDER BY id').map((m) => ({
  id: m.id,
  ollama: m.repo === 'ollama',
  size: m.size,
  status: jobs.get(m.id)?.verifying ? 'verifying' : m.status,
  error: m.error,
  done: m.status === 'ready' ? m.size : jobs.get(m.id)?.done ?? bytesOnDisk({ ...m, files: JSON.parse(m.files) }),
}));

export function modelFile(id) {
  const model = row(String(id));
  if (model.status !== 'ready') throw new UserError(409, 'That model has not finished downloading.');
  return fileIn(model.id, model.files[0]);
}

export function projectorFile(id) {
  const model = row(String(id));
  const f = model.files.find(({ path }) => PROJECTOR.test(basename(path)));
  return f && fileIn(model.id, f);
}

// shortcut: colibrì gets no pictures; it reads them for some models, but needs Pillow and numpy.
export const seesPictures = async (id) => !!projectorFile(id) && !await runsFromDisk(id);

export async function runsFromDisk(id) {
  if (!engine.gpus.length) await engine.detectGpus();
  return fromDisk(modelFile(id), engine.gpus);
}

export async function addModel(repo, id) {
  const variant = (await variantsOf(String(repo))).find((v) => v.id === id);
  if (!variant) throw new UserError(404, 'That version no longer exists on Hugging Face.');
  run(`INSERT INTO models VALUES (?, ?, ?, ?, 'paused', NULL) ON CONFLICT DO NOTHING`,
    id, repo, JSON.stringify(variant.files), variant.size);
  await resumeModel(id);
}

export async function resumeModel(id) {
  const model = row(id);
  if (jobs.has(id) || model.status === 'ready') return;
  const job = { abort: new AbortController(), done: bytesOnDisk(model), verifying: false };
  jobs.set(id, job); // before the first await, so a double click starts one download
  try {
    await mkdir(folder(id), { recursive: true });
    const disk = await statfs(folder(id));
    if (disk.bavail * disk.bsize < model.size - job.done) throw new UserError(507, 'There is not enough free disk space for this model.');
  } catch (e) {
    jobs.delete(id);
    throw e;
  }
  run(`UPDATE models SET status = 'downloading', error = NULL WHERE id = ?`, id);
  job.finished = fetchAll(model, job)
    .then(() => ['ready', null], (e) => {
      if (job.abort.signal.aborted) return ['paused', null];
      if (!(e instanceof UserError)) console.error(e);
      return ['error', e.message];
    })
    .then(([status, error]) => {
      jobs.delete(id);
      run('UPDATE models SET status = ?, error = ? WHERE id = ?', status, error, id);
    });
}

async function fetchAll(model, job) {
  let before = 0;
  for (const f of model.files) {
    job.verifying = false;
    await download(`${HUB}/${model.repo}/resolve/main/${f.path.split('/').map(encodeURIComponent).join('/')}`, fileIn(model.id, f), {
      ...f,
      headers,
      signal: job.abort.signal,
      onProgress(done) {
        job.done = before + done;
        job.verifying = done >= f.size;
      },
    });
    before += f.size;
  }
}

export async function pauseModel(id) {
  const job = jobs.get(id);
  job?.abort.abort();
  await job?.finished;
}

export async function removeModel(id) {
  row(id); // only known ids may reach the file system
  await pauseModel(id);
  if (engine.loaded === id || engine.loading === id) await engine.unload();
  await rm(folder(id), { recursive: true, force: true });
  run('DELETE FROM models WHERE id = ?', id);
}
