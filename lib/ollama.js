import { setTimeout as sleep } from 'node:timers/promises';
import { run, setting } from './db.js';
import { engine } from './engine.js';
import { UserError } from './errors.js';
import { BUDGET } from './params.js';
import { patientFetch } from './patient.js';
import { lines } from '../public/lines.js';

// Ollama keeps running its own models; Titanium only lists them and passes messages on.
const PREFIX = 'ollama/';

async function call(path, { body, signal, base = setting('ollamaUrl') } = {}) {
  try {
    return await patientFetch(base + path, { signal, ...(body && { method: 'POST', body: JSON.stringify(body) }) });
  } catch (e) {
    if (signal?.aborted && signal.reason?.name !== 'TimeoutError') throw e;
    throw new UserError(502, `Ollama does not answer at ${base}. Start Ollama, or change the address under Settings, Connections.`);
  }
}

async function callJson(path, options) {
  const res = await call(path, options);
  const answer = await res.json().catch(() => null);
  if (answer && res.ok) return answer;
  throw new UserError(502, answer?.error ? `Ollama says: ${answer.error}` : `The program at ${setting('ollamaUrl')} does not answer like Ollama. Check the address under Settings, Connections.`);
}

export async function importOllama() {
  const signal = AbortSignal.timeout(20_000);
  const { models } = await callJson('/api/tags', { signal });
  if (!Array.isArray(models)) throw new UserError(502, `The program at ${setting('ollamaUrl')} does not answer like Ollama. Check the address under Settings, Connections.`);
  const chatModels = (await Promise.all(models.map(async (m) => {
    const { capabilities } = await callJson('/api/show', { body: { model: m.name }, signal });
    return !capabilities || capabilities.includes('completion') ? m : null; // leaves out embedding models
  }))).filter(Boolean);
  run(`DELETE FROM models WHERE repo = 'ollama'`); // forget those removed from Ollama
  for (const m of chatModels) run(`INSERT INTO models VALUES (?, 'ollama', '[]', ?, 'ready', NULL)`, PREFIX + m.name, m.size);
  return chatModels.length;
}

const can = async (id, what) => {
  const { capabilities = [] } = await callJson('/api/show', { body: { model: id.slice(PREFIX.length) }, signal: AbortSignal.timeout(20_000) });
  return capabilities.includes(what);
};
export const canSee = (id) => can(id, 'vision');
export const canUseTools = (id) => can(id, 'tools').catch(() => false); // the chat itself says so when Ollama is not running

async function* parts(body) {
  for await (const line of lines(body)) {
    if (!line) continue;
    const { message, error, eval_count: tokens, done_reason: why } = JSON.parse(line);
    if (error) throw new UserError(502, `The model stopped: ${error}`);
    yield { text: message?.content, reasoning: message?.thinking, tokens, cut: why === 'length', calls: message?.tool_calls?.filter((c) => c.function?.name).map(({ function: f }) => ({ name: f.name, args: f.arguments ?? {} })) };
  }
}

// Some models have levels of their own, such as low, high and xhigh. Low, Medium and High then mean the first, middle and last.
export function ollamaLevel(level, values = []) {
  const own = values.filter((v) => typeof v === 'string' && !/^(off|none)$/.test(v));
  if (level === 'off' || own.length < 2) return level !== 'off';
  if (['low', 'medium', 'high'].every((v) => own.includes(v))) return level;
  return own[{ low: 0, medium: Math.floor(own.length / 2), high: own.length - 1 }[level]];
}

// Models can think for thousands of tokens even on their own low level. This stops the reasoning at `budget` tokens and asks for the answer with the notes so far.
async function* capped(answer, body, budget, signal) {
  let notes = '';
  let used = 0; // Ollama sends about one piece per token
  for await (const part of parts(answer)) {
    if (part.reasoning) {
      notes += part.reasoning;
      used++;
    }
    yield part;
    if (used >= budget && !part.text && !part.calls) break; // leaving the loop closes the connection, which stops Ollama
    if (part.text || part.calls) budget = Infinity; // the answer has begun
  }
  if (used < budget) return;
  const last = body.messages.at(-1);
  const question = last.role === 'user' ? last : { role: 'user', content: '' }; // after a tool, its result comes last
  const earlier = last.role === 'user' ? body.messages.slice(0, -1) : body.messages;
  const { num_predict: limit } = body.options;
  const rest = await call('/api/chat', { signal, body: {
    ...body,
    think: false,
    options: { ...body.options, ...(limit && { num_predict: Math.max(1, limit - used) }) },
    messages: [...earlier, { ...question, content: `${question.content}\n\n[You have already thought about this. Your notes so far:\n${notes}\n]\nUse the notes and ${body.tools ? 'call the tool you need now, or write the final answer if nothing is left to do' : 'write only the final answer now'}.` }],
  } });
  if (!rest.ok) throw new Error(`Ollama answered ${rest.status}: ${await rest.text()}`);
  for await (const part of parts(rest.body)) yield { ...part, ...(part.tokens && { tokens: part.tokens + used }) };
}

const keepAlive = () => (setting('keepMinutes') ? `${setting('keepMinutes')}m` : -1);

// Loads the model without asking it anything. The context must be the same as in a chat, or Ollama loads it again there.
export async function preloadOllama(id) {
  await engine.makeRoom();
  const res = await call('/api/generate', { body: { model: id.slice(PREFIX.length), keep_alive: keepAlive(), options: { num_ctx: setting('context') } } });
  const text = await res.text();
  if (!res.ok) throw new UserError(502, `Ollama could not load the model. ${text.slice(0, 300)}`);
}

export async function askOllama(id, messages, params, signal) {
  await engine.makeRoom(signal);
  const { thinking, max_tokens, tools, ...sampling } = params;
  const model = id.slice(PREFIX.length);
  const { values } = (thinking && (await callJson('/api/show', { body: { model }, signal })).thinking) || {};
  const think = ollamaLevel(thinking, values);
  const body = {
    model,
    messages,
    stream: true,
    ...(tools && { tools }),
    keep_alive: keepAlive(),
    options: { ...sampling, num_ctx: setting('context'), ...(max_tokens && { num_predict: max_tokens }) },
    ...(thinking && { think }),
  };
  let answer = await call('/api/chat', { body, signal });
  if (answer.status === 400 && thinking && /think/i.test(await answer.clone().text())) {
    delete body.think; // the model cannot think
    answer = await call('/api/chat', { body, signal });
  }
  const canStop = !values || values.some((v) => v === false || v === 'off'); // the answer is asked for with thinking off
  const budget = body.think && canStop && BUDGET[thinking];
  return { answer, parts: budget ? (stream) => capped(stream, body, budget, signal) : parts, release() {} };
}

// The model Ollama has in memory now, or null. The page asks often, so a slow Ollama must not hold it up.
export async function loadedInOllama() {
  try {
    const { models } = await (await call('/api/ps', { signal: AbortSignal.timeout(500) })).json();
    return models?.length ? PREFIX + models[0].name : null;
  } catch { return null; }
}

// Ollama keeps its last model in memory for a while. Without this, Titanium's own model has to start on the processor.
export async function emptyOllama() {
  const signal = AbortSignal.timeout(15_000);
  const loaded = async () => (await (await call('/api/ps', { signal })).json()).models ?? [];
  try {
    for (const { name } of await loaded()) await (await call('/api/generate', { body: { model: name, keep_alive: 0 }, signal })).text();
    while ((await loaded()).length) await sleep(200, null, { signal });
  } catch { /* Ollama is not running, or is still answering someone: the model then starts with the memory that is left */ }
}

export async function proxyOllama(path, body, signal) {
  await engine.makeRoom(signal);
  return { answer: await call(path, { body: { ...body, model: body.model.slice(PREFIX.length) }, signal }), release() {} };
}
