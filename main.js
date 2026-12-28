import { randomInt, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { STATUS_CODES, createServer } from 'node:http';
import { readFile, readdir, rm } from 'node:fs/promises';
import { hostname, totalmem } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { backup } from 'node:sqlite';
import { pipeline } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { apiKeyUser, changePassword, createApiKey, endSession, rename, resetPassword, sessionUser, signIn, signUp, startSession } from './lib/auth.js';
import { best, forgetTest, interrupted, personFirst, pick, results, samples, startTest, stopTest, testWhenFree, testing, unpick } from './lib/best.js';
import { putCard, sendShown } from './lib/cards.js';
import { findChats } from './lib/chats.js';
import { chromeStatus, closeChrome, useChrome } from './lib/chrome.js';
import { acceptComputer, addComputer, addComputerAs, createCode, dropCode, forgetAccount, forward, listComputers, removeComputer } from './lib/computers.js';
import { guess, split, summaryRequest } from './lib/compact.js';
import { DATA, all, db, get, run, saveSetting, setting } from './lib/db.js';
import { engine } from './lib/engine.js';
import { UserError } from './lib/errors.js';
import { hardware } from './lib/hardware.js';
import { HELPER_HINT } from './lib/helpers.js';
import { makers } from './lib/images.js';
import { checkLink, linkOf, linkStatus, linkTo, linkedUser, startLink, unlink, viaLink } from './lib/link.js';
import { listLibrary, sendMade, startLibrary } from './lib/library.js';
import { addConnectors, listConnectors, removeConnector, turnConnector } from './lib/mcp.js';
import { addModel, isOllama, listModels, modelFile, pauseModel, projectorFile, removeModel, resumeModel, runsFromDisk, search, seesPictures, streams, variantsOf } from './lib/models.js';
import { askOllama, canSee, canUseTools, emptyOllama, importOllama, loadedInOllama, preloadOllama, proxyOllama } from './lib/ollama.js';
import { patientFetch } from './lib/patient.js';
import { cleanParams, thinkingOptions } from './lib/params.js';
import { phoneOff, phoneOn, phoneStatus } from './lib/phone.js';
import { isOn, listPlugins, turnPlugin } from './lib/plugins.js';
import { deleteProject, listProjects, ownProject, readProject, saveProject } from './lib/projects.js';
import { deleteSkill, listSkills, saveSkill, skillHint } from './lib/skills.js';
import { MAX_BYTES, localLanguage, speech } from './lib/speech.js';
import { deleteTask, listTasks, pauseTask, runNow, startTasks, stopAllTasks, stopTasks } from './lib/schedule.js';
import { stopOlder } from './lib/takeover.js';
import { ALONE_HINT, CHROME_HINT, askUser, chromeTools, describe, forHelpers, forget, hint, loadTools, memories, moreTools, remembered, reply, today, toolSearch, unattended, useTool } from './lib/tools.js';
import { PAGE_RULES } from './public/cards.js';
import { lines } from './public/lines.js';

const PORT = Number(process.env.PORT ?? 3000);
const STATIC = {
  '/': ['index.html', 'text/html'],
  '/style.css': ['style.css', 'text/css'],
  '/app.js': ['app.js', 'text/javascript'],
  '/cards.js': ['cards.js', 'text/javascript'],
  '/page.html': ['page.html', 'text/html'],
  '/best.js': ['best.js', 'text/javascript'],
  '/find.js': ['find.js', 'text/javascript'],
  '/projects.js': ['projects.js', 'text/javascript'],
  '/library.js': ['library.js', 'text/javascript'],
  '/plugins.js': ['plugins.js', 'text/javascript'],
  '/glass.js': ['glass.js', 'text/javascript'],
  '/markdown.js': ['markdown.js', 'text/javascript'],
  '/settings.js': ['settings.js', 'text/javascript'],
  '/params.js': ['params.js', 'text/javascript'],
  '/mic.js': ['mic.js', 'text/javascript'],
  '/tour.js': ['tour.js', 'text/javascript'],
  '/lines.js': ['lines.js', 'text/javascript'],
  '/icon.svg': ['icon.svg', 'image/svg+xml'],
};

function send(res, status, body) {
  const text = JSON.stringify(body); // first, because it can fail
  res.writeHead(status, { 'content-type': 'application/json' }).end(text);
}

async function readBody(req, limit, problem) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size <= limit) chunks.push(chunk);
  }
  // Read to the end first: what is left would block the next request on the same connection.
  if (size > limit) throw new UserError(413, problem);
  return Buffer.concat(chunks);
}

async function readJson(req, limit = 1 << 20) {
  const text = (await readBody(req, limit, 'That message is too long.')).toString();
  try {
    const body = JSON.parse(text || '{}');
    if (body && typeof body === 'object') return body;
  } catch { /* answered below */ }
  throw new UserError(400, 'The request is not valid JSON.');
}

async function* llamaParts(body) {
  const calls = []; // arrive in pieces
  for await (const line of lines(body)) {
    if (!line.startsWith('data: {')) continue;
    const { choices, error, timings, usage } = JSON.parse(line.slice(6));
    if (error) throw new UserError(502, `The model stopped: ${error.message}`);
    for (const { index = 0, id, function: f } of choices?.[0]?.delta?.tool_calls ?? []) {
      calls[index] ??= { id: '', name: '', args: '' };
      calls[index].id ||= id ?? '';
      calls[index].name += f?.name ?? '';
      calls[index].args += f?.arguments ?? '';
    }
    yield { text: choices?.[0]?.delta?.content, reasoning: choices?.[0]?.delta?.reasoning_content, cut: choices?.[0]?.finish_reason === 'length', tokens: timings?.predicted_n ?? usage?.completion_tokens };
  }
  const values = (json) => { try { return JSON.parse(json || '{}'); } catch { return null; } };
  if (calls.length) yield { calls: calls.filter((c) => c?.name).map(({ id, name, args }) => ({ id, name, args: values(args) })) };
}

// Loads the model if needed. The caller must call release().
async function load(model, signal) {
  const files = [modelFile(model), projectorFile(model)]; // first, so an unknown model does not empty the memory
  if (engine.loaded !== model && engine.loading !== model) await emptyOllama();
  return engine.acquire(model, ...files, signal);
}

// Sends a request to the model, loading it first. The caller must call release().
// `build` makes the body once it is known what the model can do.
async function ask(path, model, build, signal) {
  const { url, key, caps, release } = await load(model, signal);
  try {
    const answer = await patientFetch(url + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify(build(caps)),
      signal,
    });
    return { answer, release, parts: llamaParts };
  } catch (e) {
    release();
    throw e;
  }
}

function abortOnClose(res) {
  const abort = new AbortController();
  res.on('close', () => abort.abort());
  return abort.signal;
}

const mayUseTools = (req, user) => user.role === 'admin' && !req.open && !viaLink(req);


const ownChat = (id, user) => {
  const chat = get('SELECT * FROM chats WHERE id = ? AND user_id = ?', Number(id) || 0, user.id);
  if (!chat) throw new UserError(404, 'That chat does not exist.');
  return chat;
};

const conversation = (id) => all('SELECT role, content, reasoning, images, cards FROM messages WHERE chat_id = ? ORDER BY id', id).map((m) => ({ ...m, images: JSON.parse(m.images), cards: JSON.parse(m.cards) }));

// Pictures the way llama-server wants them. Ollama takes them as they are stored.
const withPictures = ({ images, ...m }) => (images ? { ...m, content: [
  ...images.map((i) => ({ type: 'image_url', image_url: { url: `data:image/${i.startsWith('/9j/') ? 'jpeg' : 'png'};base64,${i}` } })),
  ...(m.content ? [{ type: 'text', text: m.content }] : []),
] } : m);

// `ifAble`: the tools are only a help here, so a model that cannot use tools goes without.
const complete = (model, messages, { tools, ifAble, ...options }, signal) => {
  if (isOllama(model)) return askOllama(model, messages, { ...options, ...(tools && { tools }) }, signal);
  const { thinking, ...sampling } = options;
  return ask('/v1/chat/completions', model,
    (caps) => ({ model, stream: true, stream_options: { include_usage: true }, messages: messages.map(withPictures), ...(tools && (!ifAble || caps.supports_tools) && { tools }), ...sampling, ...thinkingOptions(thinking, caps) }), signal);
};

async function summarize(model, before, old, signal) {
  const { answer, release, parts } = await complete(model, summaryRequest(before, old, setting('context')), { thinking: 'off', max_tokens: 3000 }, signal);
  try {
    if (!answer.ok) return '';
    let text = '';
    for await (const part of parts(answer.body)) text += part.text ?? '';
    return text.trim();
  } finally {
    release();
  }
}

// A question that was stopped has no answer, and some models refuse two questions in a row.
const joinTurns = (list, m) => {
  const last = list.at(-1);
  if (last?.role !== m.role) return [...list, m];
  const images = [...last.images ?? [], ...m.images ?? []];
  return [...list.slice(0, -1), { ...last, content: `${last.content}\n\n${m.content}`, ...(images.length && { images }) }];
};

// Saves what the person wrote, in a new chat if there is none yet, and gives the chat's id.
function saveQuestion(id, user, model, params, content, images, project = null) {
  if (id) run('UPDATE chats SET updated = ?, model = ?, params = ?, archived = 0 WHERE id = ?', Date.now(), model, JSON.stringify(params), id);
  else {
    id = Date.now() * 1000 + randomInt(1000); // never used again after a delete, so a late answer cannot land in someone else's chat
    // The project may have been deleted while the model was loading.
    run('INSERT INTO chats (id, user_id, title, model, updated, params, project_id) VALUES (?, ?, ?, ?, ?, ?, (SELECT id FROM projects WHERE id = ?))',
      id, user.id, content.trim().replace(/\s+/g, ' ').slice(0, 80) || 'Picture', model, Date.now(), JSON.stringify(params), project);
  }
  run(`INSERT INTO messages (chat_id, role, content, images) VALUES (?, 'user', ?, ?)`, id, content, JSON.stringify(images));
  return id;
}

async function refusal(answer) {
  const { error } = await answer.json().catch(() => ({}));
  return new UserError(502, error?.type === 'exceed_context_size_error' || error?.code === 'context_length_exceeded'
    ? 'This chat is longer than the model can read. Start a new chat, or raise the context length in Settings.'
    : `The model could not answer. ${error?.message ?? error ?? ''}`);
}

// Results of tools fill what the model can read. The oldest give way first, then the end of the newest.
function shorten(messages, described, room) {
  const most = room * 0.75 - guess({ content: JSON.stringify(described) });
  const over = () => messages.reduce((sum, m) => sum + guess(m), 0) - most;
  const results = messages.filter((m) => m.role === 'tool' && m.content.length > 300);
  for (const m of results.slice(0, -1)) if (over() > 0) m.content = `${m.content.slice(0, 200)}\n(The rest is left out. Read it again if you need it.)`;
  const last = results.at(-1);
  if (last && over() > 0) last.content = `${last.content.slice(0, Math.max(300, last.content.length - over() * 3))}\n(cut off here)`;
}

// A model that cannot summarize would make every message in a long chat wait for a new try.
const failedSummaries = new Map(); // chat -> how many messages it had

const makerState = ({ id, name, what, about, needs, licence, status, done, total, error, steps }) => ({ id, name, what, about, needs, licence, status, done, total, error, steps });

// A picture or a video. Both are kept with the message as base64.
// shortcut: a chat with many videos opens slowly, because it is sent in one piece; keep them in files when that bites.
async function draw(maker, res, user, { id, project, params, content, shape }) {
  if (maker.status !== 'ready') throw new UserError(409, `${maker.name} is not installed. The admin can download it on the page Best for this computer.`);
  if (!Object.hasOwn(maker.shapes, shape)) throw new UserError(400, 'Choose a shape from the list.');
  if (content.length > 4000) throw new UserError(413, `Describe the ${maker.what} in at most 4000 characters.`);
  const signal = abortOnClose(res);
  id = saveQuestion(id, user, maker.id, params, content, [], project);
  res.writeHead(200, { 'content-type': 'application/x-ndjson', 'x-chat-id': id });
  const tell = (part) => res.write(`${JSON.stringify(part)}\n`);
  tell({ step: 0 });
  try {
    const made = await engine.alone(() => maker.make(content, shape, { signal, onStep: (step) => tell({ step }), before: emptyOllama }), signal);
    const text = `Made with ${maker.id.split('/')[1]}.`;
    if (get('SELECT 1 FROM chats WHERE id = ?', id)) {
      run(`INSERT INTO messages (chat_id, role, content, images, model) VALUES (?, 'assistant', ?, ?, ?)`, id, text, JSON.stringify([made]), maker.id);
    }
    tell({ picture: made, text });
  } catch (e) {
    if (!signal.aborted) {
      if (!(e instanceof UserError)) console.error(e);
      tell({ error: e instanceof UserError ? e.message : `The ${maker.what} could not be made.` });
    }
  }
  res.end();
}

// One answer as it is written: `text` and `reasoning` are all of it, `last` is the text after the last tool.
const blank = () => ({ cards: [], text: '', reasoning: '', last: '', exact: 0, pieces: 0 }); // pieces: about one per token, for answers that are stopped before the real count arrives

// The chat may have been deleted while the model was writing.
function saveAnswer(id, model, { text, reasoning, exact, pieces, cards }) {
  if ((text || reasoning) && get('SELECT 1 FROM chats WHERE id = ?', id)) {
    run(`INSERT INTO messages (chat_id, role, content, reasoning, model, tokens, cards) VALUES (?, 'assistant', ?, ?, ?, ?, ?)`,
      id, text, reasoning, model, exact || pieces, JSON.stringify(cards));
  }
}

// The model writes, uses tools and reads what they gave, until it is done. `out` fills on the way, so what was written before a stop can be kept.
// `gather` gives the tools again after each round. `started` is called when the model has accepted the question, `before` ahead of every request.
// `room` is how many tokens the conversation may fill, and `alone` means that nobody can answer questions.
async function converse({ model, messages, options, params, tools, gather, sees, userId, chatId, signal, tell: send, out, started, before, alone, ifAble, rounds = 40, room = setting('context') }) {
  const ollama = isOllama(model);
  const tell = (part) => {
    if (part.card) putCard(out.cards, part.card);
    send(part);
  };
  const opened = new Set(); // extra tools the model has asked for
  const request = async () => {
    await before?.();
    return complete(model, messages, { ...options, ...(tools && { tools: describe(tools, opened), ifAble }) }, signal);
  };
  const help = (job, stop, share) => helper(job, stop, share, { model, options, sees, userId, before });
  let { answer, release, parts } = await request();
  try {
    if (!answer.ok) throw await refusal(answer);
    started?.();
    const pages = []; // tool messages that hold a web page
    for (let round = 1; ; round++) {
      const calls = [];
      const earlier = out.exact;
      out.last = '';
      for await (const part of parts(answer.body)) {
        if (part.tokens) out.exact = earlier + part.tokens;
        if (part.calls) calls.push(...part.calls);
        if (part.cut) tell({ note: 'The answer was cut off because it reached the length limit. Set Thinking to Off or Low, or raise Longest answer or the context length in Settings.' });
        if (!part.text && !part.reasoning) continue;
        out.last += part.text ?? '';
        out.text += part.text ?? '';
        out.reasoning += part.reasoning ?? '';
        out.pieces++;
        tell({ text: part.text, reasoning: part.reasoning });
      }
      if (!tools || !calls.length) break;
      if (round > rounds) { // a model can go in circles
        const text = `\n\nStopped after ${rounds} steps.`;
        out.last += text;
        out.text += text;
        tell({ text });
        break;
      }
      release(); // the model is free while a person decides or helpers use it
      messages.push({ role: 'assistant', content: out.last, tool_calls: calls.map(({ id: callId, name, args }) => (ollama
        ? { function: { name, arguments: args } }
        : { id: callId, type: 'function', function: { name, arguments: JSON.stringify(args ?? {}) } })) });
      const pictures = [];
      let steps = 0;
      for (const call of calls) {
        // Numbers on a page or a screen are only right until the next step.
        const step = call.name.startsWith('chrome_') || (Object.hasOwn(tools, call.name) && tools[call.name].step);
        const result = step && steps++
          ? { text: 'Not done. Take one step at a time, and use the numbers from the newest list.' }
          : await useTool(tools, call, { userId, chatId, signal, tell, model, params, opened, alone, help });
        signal.throwIfAborted();
        const log = `\n\n**${call.name}** ${JSON.stringify(call.args).slice(0, 300)}: ${result.text.slice(0, 300)}\n\n`;
        out.reasoning += log;
        tell({ reasoning: log });
        if (result.said) {
          out.text += result.said;
          tell({ text: result.said });
        }
        messages.push({ role: 'tool', content: result.text, ...(ollama ? { tool_name: call.name } : { tool_call_id: call.id }) });
        if (step) pages.push(messages.at(-1));
        if (result.image && sees) pictures.push(result.image);
      }
      // Whole web pages fill the context fast, so only the newest two stay.
      for (const m of pages.splice(0, pages.length - 2)) m.content = `${m.content.split('\n', 1)[0].slice(0, 200)}\n(What it showed then is left out.)`; // the first line says what was done
      const newest = messages.at(-1);
      if (pictures.length) {
        for (const m of messages) delete m.images; // only the newest picture matters, and each one fills the context
        messages.push({ role: 'user', content: 'Here is the picture.', images: pictures.slice(-1) });
      }
      if (out.last) {
        out.text += '\n\n';
        tell({ text: '\n\n' });
      }
      tools = await gather(); // it may just have made one
      shorten(messages, describe(tools, opened), room);
      if (round === rounds) newest.content += '\n(This was your last step. Write your answer now, without tools.)';
      ({ answer, release, parts } = await request());
      if (!answer.ok) throw await refusal(answer);
    }
  } finally {
    release();
  }
}

// A second conversation for one job of the first. It can only read, and only its last words come back.
// The first one has let go of the model, so helpers wait for it like everyone else.
async function helper(job, signal, share, { model, options, sees, userId, before }) {
  const gather = async () => forHelpers(await loadTools(sees));
  const tools = await gather();
  const messages = [{ role: 'system', content: [HELPER_HINT, moreTools(tools)].filter(Boolean).join('\n\n') }, { role: 'user', content: job }];
  const out = blank();
  await converse({ model, messages, tools, gather, sees, userId, signal, tell() {}, out, before, alone: true, rounds: 12,
    // What it reads and what it writes must both fit in its share.
    options: { ...options, max_tokens: Math.min(options.max_tokens ?? Infinity, Math.floor(share * 0.4)) }, room: share * 0.8 });
  return out.last.trim();
}

async function chat(req, res, user) {
  const { chatId, model, content, images = [], shape = 'square', project: asked, params: sent } = await readJson(req, 12 << 20);
  const params = cleanParams(sent);
  // The page sends JPEG that it has already made smaller.
  if (!Array.isArray(images) || images.length > 4 || !images.every((i) => typeof i === 'string' && /^\/9j\/[A-Za-z0-9+/]+={0,2}$/.test(i))) throw new UserError(400, 'Add at most 4 JPEG pictures.');
  if (typeof content !== 'string' || (!content.trim() && !images.length)) throw new UserError(400, 'Write a message first.');
  if (content.length > 1 << 20) throw new UserError(413, 'That message is too long.');
  if (typeof model !== 'string') throw new UserError(400, 'Choose a model first.');
  const existing = chatId && ownChat(chatId, user);
  const wantedProject = existing ? existing.project_id : asked;
  const project = wantedProject ? ownProject(wantedProject, user.id) : null;
  // A shared link's owner must not leave instructions behind that apply when this chat goes on at home, where tools may be on.
  const kept = viaLink(req) ? { ...params, system: JSON.parse(existing?.params ?? '{}').system } : params;
  let id = existing?.id;
  personFirst();
  const maker = makers.find((m) => m.id === model);
  if (maker) {
    if (images.length) throw new UserError(400, `The ${maker.what} maker works from words only. Remove the picture.`);
    return draw(maker, res, user, { id, project: project?.id, params: kept, content, shape });
  }
  const earlier = id ? all('SELECT id, role, content, images FROM messages WHERE chat_id = ? AND id > ? ORDER BY id', id, existing.summary_to).map((m) => ({ ...m, images: JSON.parse(m.images) })) : [];
  const signal = abortOnClose(res);
  const { system: own, tools: wanted, chrome: picked, ...options } = params;
  const chrome = picked && isOn('chrome');
  // Tools reach the whole computer, so they are for admins, and never over the public address or a shared link.
  if (wanted && !mayUseTools(req, user)) throw new UserError(403, 'Computer tools only work for the admin, on this computer or over your own Tailscale network. Turn them off to chat here.');
  const ollama = isOllama(model);
  const sees = ollama ? (images.length || earlier.some((m) => m.images.length)) && await canSee(model) : await seesPictures(model);
  if (images.length && !sees) throw new UserError(400, 'This model cannot see pictures. Choose one that can, or remove the picture.');
  const history = [...earlier, { role: 'user', content, images }].map((m) => ({ id: m.id, role: m.role, content: m.content, ...(sees && m.role === 'user' && m.images.length && { images: m.images }) }));
  // Reading about one more tool takes long for a model that runs from the disk.
  const asks = !wanted && isOn('questions') && (ollama ? await canUseTools(model) : !await runsFromDisk(model)); // the computer tools have it too
  const eyes = sees || (ollama && chrome && await canSee(model).catch(() => false)); // `sees` is only looked up for a chat with pictures
  const gather = async () => ({ ...(asks && { ask_user: askUser }), ...(wanted && await loadTools(ollama || sees)), ...(chrome && { find_tools: toolSearch, ...chromeTools(eyes) }) });
  const tools = (asks || wanted || chrome) && await gather();
  const system = [project?.instructions, own, (wanted || chrome) && today(), wanted && hint(tools), (wanted || chrome) && moreTools(tools), wanted && await skillHint(), wanted && remembered(user.id), chrome && CHROME_HINT].filter(Boolean).join('\n\n');
  // The rest of the context is for thinking and the answer.
  const room = setting('context') * 0.7 - guess({ content: system + (existing?.summary ?? '') + (tools ? JSON.stringify(describe(tools)) : '') });
  const { old, recent } = split(history, Math.max(room, setting('context') * 0.2));
  let summary = existing?.summary ?? '';
  let note = picked && !chrome ? 'The model could not use Chrome, because it is turned off under Plugins on this computer.' : undefined;
  if (old.length && history.length < (failedSummaries.get(id) ?? -10) + 10) note = 'This chat is longer than the model can read, so it did not see the oldest messages.';
  else if (old.length) {
    // A model that runs from the disk would need many minutes to write a summary.
    const fresh = !ollama && await runsFromDisk(model) ? '' : await summarize(model, summary, old, signal).catch((e) => { if (signal.aborted) throw e; console.error(e); return ''; });
    if (fresh) failedSummaries.delete(id); else failedSummaries.set(id, history.length);
    if (fresh) run('UPDATE chats SET summary = ?, summary_to = ? WHERE id = ?', summary = fresh, old.at(-1).id, id);
    note = fresh ? 'This chat was getting long, so the model now works from a summary of the older messages. You can still read all of them here.'
      : 'This chat is longer than the model can read, so it did not see the oldest messages.';
  }
  if (guess(history.at(-1)) > setting('context')) note = 'This message is probably longer than the model can read. Send it in smaller parts, or raise the context length in Settings.';
  const intro = [system, summary && `Summary of the earlier part of this chat:\n${summary}`].filter(Boolean).join('\n\n');
  const messages = [...(intro ? [{ role: 'system', content: intro }] : []), ...recent.map(({ id: _, ...m }) => m)].reduce(joinTurns, []);
  const out = blank();
  const tell = (part) => res.write(`${JSON.stringify(part)}\n`);
  try {
    await converse({ model, messages, options, ifAble: !wanted && !chrome, params: kept, chatId: id, tools, gather, sees: ollama || sees, userId: user.id, signal, tell, out, started() {
      // Saved only once the model accepts it, so a failed attempt leaves no half chat behind.
      if (id && !get('SELECT 1 FROM chats WHERE id = ?', id)) id = undefined; // deleted while the model was loading
      id = saveQuestion(id, user, model, kept, content, images, project?.id);
      res.writeHead(200, { 'content-type': 'application/x-ndjson', 'x-chat-id': id });
      res.flushHeaders();
      if (note) tell({ note });
    } });
  } catch (e) {
    if (!res.headersSent) throw e;
    if (!signal.aborted) {
      console.error(e);
      tell({ error: e instanceof UserError ? e.message : 'The model stopped before it finished.' });
    }
  }
  saveAnswer(id, model, out);
  res.end();
}

// Does the work of a scheduled task, in a new chat. `opened` hears the number of that chat.
async function runTask(task, signal, opened) {
  personFirst(); // no model is tried out in the meantime
  const { system: own, tools: _, chrome: __, ...options } = JSON.parse(task.params);
  const user = { id: task.user_id };
  const id = saveQuestion(undefined, user, task.model, { ...JSON.parse(task.params), chrome: undefined }, task.job, []);
  run('UPDATE chats SET title = ? WHERE id = ?', `${task.name}, ${new Date().toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}`, id);
  // A task that runs all day would fill the list, so its older answer goes to the archive, unless the person went on with it.
  if (task.kind === 'every') run('UPDATE chats SET archived = 1 WHERE id = ? AND user_id = ? AND (SELECT count(*) FROM messages WHERE chat_id = chats.id) <= 2', task.chat_id, user.id);
  opened(id);
  const out = blank();
  try {
    const ollama = isOllama(task.model);
    const sees = ollama ? await canSee(task.model) : await seesPictures(task.model);
    const gather = async () => unattended(await loadTools(sees));
    const tools = await gather();
    const system = [own, today(), hint(tools), ALONE_HINT, moreTools(tools), await skillHint(), remembered(user.id)].filter(Boolean).join('\n\n');
    const messages = [{ role: 'system', content: system }, { role: 'user', content: task.job }];
    await converse({ model: task.model, messages, options, params: JSON.parse(task.params), tools, gather, sees, userId: user.id, signal, tell() {}, out, alone: true, before: () => nobodyAsks(signal) });
  } catch (e) {
    const why = signal.aborted ? signal.reason : e;
    if (!signal.aborted && !(e instanceof UserError)) console.error(e);
    out.text += `\n\n${why instanceof UserError ? why.message : signal.aborted ? 'The task was stopped.' : 'The model stopped before it finished.'}`;
  }
  out.text = out.text.trim() || 'The model gave no answer.';
  saveAnswer(id, task.model, out);
}

// Questions from people and programs that are being answered now. An answer lets go of its model while it uses tools, so engine.busy does not tell.
let people = 0;
const counted = (job) => async (...args) => {
  people++;
  try { return await job(...args); } finally { people--; }
};
const isQuiet = () => !people && !testing() && !engine.drawing && !engine.loading;
// Another model must not take the place of the one a person is using, also not halfway through a task.
async function nobodyAsks(signal) {
  while (!isQuiet()) await sleep(500, null, { signal });
}

// The OpenAI-compatible API, for other programs.
async function openai(req, res, path) {
  const user = apiKeyUser(req);
  if (!user) throw new UserError(401, 'Send an API key from Titanium settings as a Bearer token.');
  needsHere(user);
  if (req.method === 'GET' && path === '/v1/models') {
    const ready = listModels().filter((m) => m.status === 'ready');
    return send(res, 200, { object: 'list', data: ready.map((m) => ({ id: m.id, object: 'model', owned_by: m.id.split('/')[0] })) });
  }
  if (req.method !== 'POST' || !['/v1/chat/completions', '/v1/completions'].includes(path)) throw new UserError(404, 'Unknown endpoint.');
  const signal = abortOnClose(res);
  const body = await readJson(req, 32 << 20);
  personFirst();
  const { answer, release } = isOllama(body.model) ? await proxyOllama(path, body, signal) : await ask(path, body.model, () => body, signal);
  try {
    res.writeHead(answer.status, { 'content-type': answer.headers.get('content-type') ?? 'application/json' });
    await pipeline(Readable.fromWeb(answer.body), res);
  } catch (e) {
    if (!signal.aborted) throw e;
  } finally {
    release();
  }
}

const needsAdmin = (user) => {
  if (user.role !== 'admin') throw new UserError(403, 'Only the admin can do that.');
};
// Connectors, skills and scheduled tasks reach the computer, so the same limits as for the tools themselves.
const needsTools = (req, user) => {
  needsAdmin(user);
  if (!mayUseTools(req, user)) throw new UserError(403, 'This can only be used on this computer or over your own Tailscale network.');
};
// Some accounts only pass through here to reach their own computers.
const mayUseHere = (user) => user.role === 'admin' || user.here === 1;
const needsHere = (user) => {
  if (!mayUseHere(user)) throw new UserError(403, 'Your account cannot use this computer. Choose one of your own, or ask the admin.');
};
const ANYONE = new Set(['POST /api/signout', 'POST /api/password', 'POST /api/profile',
  'GET /api/computers', 'POST /api/computers/code', 'DELETE /api/computers']);
const OK = { ok: true };

const whole = (min, max) => (v) => (Number.isInteger(v) && v >= min && v <= max ? v : null);
const SETTINGS = {
  context: ['Choose a context length from the list.', whole(2048, 1 << 20)],
  keepMinutes: ['Choose a time from the list.', whole(0, 1440)],
  signups: ['Choose on or off.', whole(0, 1)],
  chrome: ['Choose on or off.', whole(0, 1)],
  autoTest: ['Choose on or off.', whole(0, 1)],
  ollamaUrl: ['Enter an address such as http://127.0.0.1:11434.', (v) => (/^https?:$/.test(URL.parse(v)?.protocol) ? URL.parse(v).origin : null)],
};

// Admins act on other people only, so there is always at least one admin left.
const otherUser = (id, admin) => {
  needsAdmin(get('SELECT role FROM users WHERE id = ?', admin.id) ?? {}); // again, because another admin may have acted while this request arrived
  if (Number(id) === admin.id) throw new UserError(400, 'You cannot do that to your own account.');
  const user = get('SELECT id FROM users WHERE id = ?', Number(id) || 0);
  if (!user) throw new UserError(404, 'That account does not exist.');
  return user.id;
};

const usage = (where, ...args) => all(`
  SELECT users.name AS user, coalesce(nullif(messages.model, ''), chats.model) AS model, count(*) AS answers, sum(messages.tokens) AS tokens
  FROM messages JOIN chats ON chats.id = chat_id JOIN users ON users.id = user_id
  WHERE messages.role = 'assistant' ${where} GROUP BY users.id, 2 ORDER BY tokens DESC, answers DESC`, ...args);

// One text can hold about 500 MB. Many videos and pages are more than that, so the oldest are left out.
function showable(messages) {
  let room = 200e6;
  return messages.toReversed().map((m) => {
    room -= m.images.reduce((sum, i) => sum + i.length, 0) + m.cards.reduce((sum, c) => sum + (c.html?.length ?? 0), 0);
    return room < 0 && (m.images.length || m.cards.length) ? { ...m, images: [], cards: [], content: `${m.content}\n\n(Not shown, because this chat holds too many pictures, videos and pages. Settings, Data has a button that exports them.)` } : m;
  }).reverse();
}

const makerOf = (query) => {
  const maker = makers.find((m) => m.id === query.get('id'));
  if (!maker) throw new UserError(404, 'That model does not exist.');
  return maker;
};

const signedIn = {
  'GET /api/state': async (req, res, user) => send(res, 200, {
    user: { name: user.name, email: user.email, role: user.role, tools: mayUseTools(req, user), hasKey: !!user.has_key, params: JSON.parse(user.params) },
    settings: Object.fromEntries(Object.keys(SETTINGS).map((key) => [key, setting(key)])),
    engine: { status: engine.status, done: engine.done, total: engine.total, error: engine.error },
    speech: { status: speech.status, done: speech.done, total: speech.total, error: speech.error, language: localLanguage() },
    makers: makers.map(makerState),
    tests: results(),
    best: best(),
    testing: testing(),
    interrupted: interrupted(),
    gpus: engine.gpus,
    memory: totalmem(),
    models: listModels(),
    loaded: engine.loaded ?? await loadedInOllama(),
    loading: engine.loading,
    busy: engine.busy,
    drawing: engine.drawing,
    ...(viaLink(req) && { remote: true }),
  }),
  'GET /api/hardware': async (req, res, user) => { needsAdmin(user); send(res, 200, await hardware()); },
  'POST /api/signout': (req, res) => { endSession(req, res); send(res, 200, OK); },
  'POST /api/params': async (req, res, user) => {
    // A shared link's owner must not turn on tools or give instructions for new chats at home.
    const { tools, system } = JSON.parse(user.params);
    run('UPDATE users SET params = ? WHERE id = ?', JSON.stringify(cleanParams({ ...await readJson(req), ...(viaLink(req) && { tools, system }) })), user.id);
    send(res, 200, OK);
  },
  'POST /api/profile': async (req, res, user) => { rename(user.id, (await readJson(req)).name); send(res, 200, OK); },
  'POST /api/password': async (req, res, user) => { await changePassword(req, user, await readJson(req)); dropCode(user.id); send(res, 200, OK); },
  'POST /api/settings': async (req, res, user) => {
    needsAdmin(user);
    const changes = [];
    for (const [key, value] of Object.entries(await readJson(req))) {
      if (!Object.hasOwn(SETTINGS, key)) throw new UserError(400, 'Unknown setting.');
      const [problem, check] = SETTINGS[key];
      const checked = check(value);
      if (checked === null) throw new UserError(400, problem);
      if (key === 'chrome' && checked && req.open) throw new UserError(403, 'Turn this on at the computer itself.');
      changes.push([key, checked]);
    }
    for (const change of changes) saveSetting(...change);
    if (!setting('chrome')) closeChrome();
    send(res, 200, OK);
  },
  'GET /api/chrome': (req, res, user) => { needsAdmin(user); send(res, 200, chromeStatus()); },
  'POST /api/chrome': async (req, res, user) => { needsAdmin(user); send(res, 200, await useChrome(await readJson(req))); },
  'POST /api/key': (req, res, user) => send(res, 200, { key: createApiKey(user.id) }),
  'POST /api/chat': counted(chat),
  // A choice about a tool, or what Chrome showed after a step.
  'POST /api/tool': async (req, res, user) => {
    const { id, choice, result } = await readJson(req);
    if (!reply(id, user.id, result ?? choice, mayUseTools(req, user))) throw new UserError(404, 'That question is no longer open.');
    send(res, 200, OK);
  },
  // A file that a tool showed in the chat.
  'GET /api/shown': async (req, res, user, query) => {
    if (!mayUseTools(req, user)) throw new UserError(403, 'Files are only shown to the admin, on this computer or over your own Tailscale network.');
    await sendShown(req, res, user.id, query.get('id'));
  },
  'GET /api/chats': (req, res, user, query) => send(res, 200, all('SELECT id, title, project_id AS project FROM chats WHERE user_id = ? AND archived = ? ORDER BY updated DESC', user.id, query.has('archived') ? 1 : 0)),
  'GET /api/chats/search': (req, res, user, query) => send(res, 200, findChats(query.get('q'), user.id)),
  'POST /api/chat/archive': async (req, res, user, query) => {
    run('UPDATE chats SET archived = ? WHERE id = ?', (await readJson(req)).archived ? 1 : 0, ownChat(query.get('id'), user).id);
    send(res, 200, OK);
  },
  'POST /api/chat/project': async (req, res, user, query) => {
    const { project } = await readJson(req);
    run('UPDATE chats SET project_id = ? WHERE id = ?', project === null ? null : ownProject(project, user.id).id, ownChat(query.get('id'), user).id);
    send(res, 200, OK);
  },
  'GET /api/chat': (req, res, user, query) => {
    const { id, title, model, params, project_id: project } = ownChat(query.get('id'), user);
    send(res, 200, { id, title, model, project, params: JSON.parse(params), messages: showable(conversation(id)) });
  },
  // What models made for this person, in all chats.
  'GET /api/library': (req, res, user, query) => send(res, 200, listLibrary(user.id, query.get('kind') ?? '', query.get('before') ?? '')),
  'GET /api/library/item': (req, res, user, query) => sendMade(req, res, user.id, query.get('id'), query.get('n')),
  'DELETE /api/chat': (req, res, user, query) => {
    run('DELETE FROM chats WHERE id = ?', ownChat(query.get('id'), user).id);
    send(res, 200, OK);
  },
  // Making, changing and deleting are not open to a shared link, see lib/link.js: instructions left there would apply at home.
  'GET /api/projects': (req, res, user) => send(res, 200, listProjects(user.id)),
  'GET /api/project': (req, res, user, query) => send(res, 200, readProject(query.get('id'), user.id)),
  'POST /api/projects': async (req, res, user) => send(res, 200, { id: saveProject(await readJson(req), user.id) }),
  'DELETE /api/projects': (req, res, user, query) => { deleteProject(query.get('id'), user.id); send(res, 200, OK); },
  'GET /api/memories': (req, res, user) => send(res, 200, memories(user.id)),
  'DELETE /api/memories': (req, res, user, query) => { forget(user.id, query.get('id')); send(res, 200, OK); },
  // Tasks use tools on this computer, so they are closed where tools are.
  'GET /api/tasks': (req, res, user) => { needsTools(req, user); send(res, 200, listTasks(user.id)); },
  'POST /api/tasks/run': (req, res, user, query) => { needsTools(req, user); runNow(query.get('id'), user.id); send(res, 202, OK); },
  'POST /api/tasks/pause': async (req, res, user, query) => { needsTools(req, user); pauseTask(query.get('id'), user.id, (await readJson(req)).paused === true); send(res, 200, OK); },
  'DELETE /api/tasks': (req, res, user, query) => { needsTools(req, user); deleteTask(query.get('id'), user.id); send(res, 200, OK); },
  // Models follow what a skill says, so only those who may use tools can change one.
  'GET /api/skills': async (req, res, user) => { needsTools(req, user); send(res, 200, await listSkills()); },
  'POST /api/skills': async (req, res, user) => { needsTools(req, user); await saveSkill(await readJson(req)); send(res, 200, OK); },
  'DELETE /api/skills': async (req, res, user, query) => { needsTools(req, user); await deleteSkill(query.get('name')); send(res, 200, OK); },
  // Everyone may see what models can do here, but only those who may use tools can change it.
  'GET /api/plugins': (req, res) => send(res, 200, listPlugins()),
  'POST /api/plugins': async (req, res, user) => {
    needsTools(req, user);
    const { id, on } = await readJson(req);
    turnPlugin(id, on);
    if (!isOn('chrome')) closeChrome();
    if (!isOn('tasks')) stopAllTasks();
    send(res, 200, OK);
  },
  'DELETE /api/chats': (req, res, user) => { run('DELETE FROM chats WHERE user_id = ?', user.id); send(res, 200, OK); },
  // Message by message, because all of it can be more than one text can hold.
  'GET /api/export': async (req, res, user) => {
    const projects = all('SELECT name AS project, instructions FROM projects WHERE user_id = ? ORDER BY id', user.id);
    const chats = all('SELECT id, title, model, updated, archived, (SELECT name FROM projects WHERE id = project_id) AS project FROM chats WHERE user_id = ? ORDER BY id', user.id);
    res.writeHead(200, { 'content-type': 'application/json', 'content-disposition': 'attachment; filename="titanium-chats.json"' });
    await pipeline(Readable.from((function* () {
      yield `[${projects.map((p) => `\n${JSON.stringify(p, null, 2)}`).join(',')}`;
      for (const [n, { id, updated, archived, ...chat }] of chats.entries()) {
        yield `${n || projects.length ? ',' : ''}\n${JSON.stringify({ ...chat, archived: !!archived, updated: new Date(updated).toISOString() }, null, 2).slice(0, -2)},\n  "messages": [`;
        for (const [k, m] of all('SELECT id FROM messages WHERE chat_id = ? ORDER BY id', id).entries()) {
          const row = get('SELECT role, content, reasoning, images, cards FROM messages WHERE id = ?', m.id);
          if (row) yield `${k ? ',' : ''}\n    ${JSON.stringify({ ...row, images: JSON.parse(row.images), cards: JSON.parse(row.cards) })}`;
        }
        yield '\n  ]\n}';
      }
      yield '\n]\n';
    })()), res);
  },
  'GET /api/usage': (req, res, user) => send(res, 200, usage('AND users.id = ?', user.id)),
  'GET /api/analytics': (req, res, user) => { needsAdmin(user); send(res, 200, usage('')); },
  'GET /api/backup': async (req, res, user) => {
    needsAdmin(user);
    const copy = join(DATA, `backup-${randomUUID()}.db`);
    try {
      await backup(db, copy);
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="titanium-backup.db"' });
      await pipeline(createReadStream(copy), res);
    } finally {
      await rm(copy, { force: true });
    }
  },
  'GET /api/users': (req, res, user) => {
    needsAdmin(user);
    send(res, 200, all('SELECT id, name, email, role, here, (SELECT count(*) FROM chats WHERE user_id = users.id) AS chats FROM users ORDER BY id'));
  },
  'POST /api/users': async (req, res, user) => {
    needsAdmin(user);
    const person = await readJson(req);
    await signUp(person, person.here === true);
    send(res, 200, OK);
  },
  'POST /api/users/here': async (req, res, user) => {
    needsAdmin(user);
    const { id, here } = await readJson(req);
    run('UPDATE users SET here = ? WHERE id = ?', here === true ? 1 : 0, otherUser(id, user));
    send(res, 200, OK);
  },
  'POST /api/users/role': async (req, res, user) => {
    needsAdmin(user);
    const { id, admin } = await readJson(req);
    run('UPDATE users SET role = ? WHERE id = ?', admin ? 'admin' : 'user', otherUser(id, user));
    if (!admin) stopTasks(Number(id));
    send(res, 200, OK);
  },
  'POST /api/users/password': async (req, res, user) => {
    needsAdmin(user);
    const { id, password } = await readJson(req);
    await resetPassword(otherUser(id, user), password);
    dropCode(Number(id));
    send(res, 200, OK);
  },
  'DELETE /api/users': (req, res, user, query) => {
    needsAdmin(user);
    const id = otherUser(query.get('id'), user);
    stopTasks(id);
    run('DELETE FROM users WHERE id = ?', id);
    forgetAccount(id);
    checkLink();
    send(res, 200, OK);
  },
  'GET /api/computers': (req, res, user) => send(res, 200, {
    user: { name: user.name, email: user.email, role: user.role },
    here: mayUseHere(user) ? { name: hostname() } : null,
    computers: listComputers(user),
    link: mayUseHere(user) ? linkOf(user.id) : null,
  }),
  'POST /api/computers/code': (req, res, user) => send(res, 200, createCode(user)),
  'DELETE /api/computers': (req, res, user, query) => { removeComputer(query.get('id'), user); send(res, 200, OK); },
  'GET /api/hub': (req, res, user) => { needsAdmin(user); send(res, 200, linkStatus()); },
  'POST /api/hub': async (req, res, user) => { needsAdmin(user); await linkTo(await readJson(req), user); send(res, 200, OK); },
  'DELETE /api/hub': (req, res, user) => { needsAdmin(user); unlink(); send(res, 200, OK); },
  'GET /api/connectors': (req, res, user) => { needsTools(req, user); send(res, 200, listConnectors()); },
  'POST /api/connectors': async (req, res, user) => { needsTools(req, user); addConnectors(await readJson(req)); send(res, 202, OK); },
  'POST /api/connectors/on': async (req, res, user) => {
    needsTools(req, user);
    const { id, on } = await readJson(req);
    turnConnector(id, on === true);
    send(res, 202, OK);
  },
  'DELETE /api/connectors': (req, res, user, query) => { needsTools(req, user); removeConnector(query.get('id')); send(res, 200, OK); },
  'POST /api/ollama': async (req, res, user) => { needsAdmin(user); send(res, 200, { count: await importOllama() }); },
  'GET /api/phone': async (req, res, user) => { needsAdmin(user); send(res, 200, await phoneStatus(server.address().port)); },
  'POST /api/phone': async (req, res, user) => {
    needsAdmin(user);
    const { on, open } = await readJson(req);
    send(res, 200, (on ? await phoneOn(server.address().port, open === true) : await phoneOff()) ?? OK);
  },
  'GET /api/search': async (req, res, user, query) => send(res, 200, await search((query.get('q') ?? '').trim().slice(0, 200))),
  'GET /api/variants': async (req, res, user, query) => {
    const repo = query.get('repo') ?? '';
    const variants = await variantsOf(repo); // also checks the name
    const disk = await streams(repo);
    send(res, 200, variants.map(({ id, label, size }) => ({ id, label, size, disk })));
  },
  'POST /api/engine': (req, res, user) => { needsAdmin(user); engine.install().catch((e) => { engine.error = e.message; }); send(res, 202, OK); },
  'POST /api/makers': (req, res, user, query) => { needsAdmin(user); makerOf(query).install(); send(res, 202, OK); },
  'DELETE /api/makers': async (req, res, user, query) => {
    needsAdmin(user);
    const maker = makerOf(query);
    if (testing()?.id === maker.id) await stopTest();
    await maker.remove();
    forgetTest(maker.id);
    send(res, 200, OK);
  },
  'GET /api/tests': (req, res, user, query) => send(res, 200, samples(query.get('kind'))),
  'POST /api/tests': async (req, res, user, query) => { needsAdmin(user); await startTest(query.get('id') ?? '', complete); send(res, 202, OK); },
  'DELETE /api/tests': async (req, res, user) => { needsAdmin(user); await stopTest(); send(res, 200, OK); },
  'POST /api/tests/pick': async (req, res, user) => {
    needsAdmin(user);
    const { id, kind } = await readJson(req);
    if (id) pick(id); else unpick(kind);
    send(res, 200, OK);
  },
  'POST /api/speech': (req, res, user) => { needsAdmin(user); speech.install().catch((e) => { speech.error = e.message; }); send(res, 202, OK); },
  'POST /api/hear': async (req, res, user, query) => {
    const signal = abortOnClose(res);
    const sound = await readBody(req, MAX_BYTES, 'That recording is too long. Record up to 5 minutes at a time.');
    send(res, 200, { text: await speech.hear(sound, query.get('language') ?? 'auto', signal) });
  },
  'POST /api/preload': async (req, res) => {
    const { model } = await readJson(req);
    if (typeof model !== 'string') throw new UserError(400, 'Choose a model first.');
    personFirst();
    if (isOllama(model)) await preloadOllama(model);
    else (await load(model, abortOnClose(res))).release();
    send(res, 200, OK);
  },
  'POST /api/unload': async (req, res, user) => {
    needsAdmin(user);
    if (engine.busy && (await readJson(req)).anyway !== true) throw new UserError(409, 'Someone is getting an answer from the model.');
    await engine.unload();
    await emptyOllama();
    send(res, 200, OK);
  },
  'POST /api/models': async (req, res, user) => {
    needsAdmin(user);
    const { repo, id } = await readJson(req);
    await addModel(repo, id);
    send(res, 202, OK);
  },
  'POST /api/models/pause': async (req, res, user, query) => { needsAdmin(user); await pauseModel(query.get('id')); send(res, 200, OK); },
  'POST /api/models/resume': async (req, res, user, query) => { needsAdmin(user); await resumeModel(query.get('id') ?? ''); send(res, 202, OK); },
  'DELETE /api/models': async (req, res, user, query) => { needsAdmin(user); await removeModel(query.get('id') ?? ''); forgetTest(query.get('id')); send(res, 200, OK); },
};

function checkSource(req) {
  // Only this computer's own names: stops web pages that point their domain at 127.0.0.1.
  const host = req.headers.host ?? '';
  const viaPhone = host !== '' && host === setting('phoneHost'); // Tailscale's https address, see lib/phone.js
  // Tailscale names the person behind requests from the owner's network and removes that header from all others.
  req.open = viaPhone && !req.headers['tailscale-user-login'];
  // What came through a proxy is not from this computer, whatever name it asks for.
  if (!viaPhone && ('x-forwarded-for' in req.headers || !/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host))) throw new UserError(403, 'Open Titanium at localhost.');
  // SameSite cookies do not separate localhost ports, so other local web apps are refused here.
  const { origin } = req.headers;
  if (origin && origin !== `${viaPhone ? 'https' : 'http'}://${host}`) throw new UserError(403, 'Requests from other sites are not allowed.');
  return viaPhone;
}

async function handle(req, res) {
  const viaPhone = checkSource(req);
  const url = URL.parse(req.url, 'http://localhost');
  if (!url) throw new UserError(400, 'The address is not valid.');
  const { pathname: path, searchParams: query } = url;
  const route = `${req.method} ${path}`;
  // First of all, so nothing below is reachable through the link unless linkedUser() allows this exact route.
  if (viaLink(req)) {
    const user = linkedUser(req, route);
    needsHere(user);
    return signedIn[route](req, res, user, query);
  }
  if (path.startsWith('/v1/')) return counted(openai)(req, res, path);
  if (req.method === 'GET' && Object.hasOwn(STATIC, path)) {
    const [file, type] = STATIC[path];
    const body = await readFile(join(import.meta.dirname, 'public', file));
    // Pages by a model run here: without Titanium's address, so without its cookies, and with no way to any other address.
    if (path === '/page.html') {
      res.setHeader('content-security-policy', `${PAGE_RULES}; frame-ancestors 'self'; sandbox allow-scripts`);
      res.setHeader('x-dns-prefetch-control', 'off'); // looking up a name would also tell someone something
    }
    return res.writeHead(200, { 'content-type': `${type}; charset=utf-8`, 'cache-control': 'no-cache' }).end(body);
  }
  if (route === 'GET /api/setup') {
    return send(res, 200, { firstRun: !get('SELECT 1 FROM users'), signups: !!setting('signups') && !req.open });
  }
  if (route === 'POST /api/signup' || route === 'POST /api/signin') {
    if (route.endsWith('up') && (req.open || (!setting('signups') && get('SELECT 1 FROM users')))) throw new UserError(403, 'New accounts are turned off. Ask the admin to add you.');
    const body = await readJson(req, 10_000);
    startSession(res, await (route.endsWith('up') ? signUp(body) : signIn(body, req.open)));
    if (viaPhone) res.setHeader('set-cookie', `${res.getHeader('set-cookie')}; Secure`);
    return send(res, 200, OK);
  }
  // A new computer: the account from the shared link becomes the admin here, with the same password.
  if (route === 'POST /api/join') {
    if (req.open || get('SELECT 1 FROM users')) throw new UserError(403, 'This Titanium is already set up. Sign in, then open Settings, Computers.');
    const { address, email, password } = await readJson(req, 10_000);
    startSession(res, await linkTo({ address, email: email ?? '', password }, null, signUp));
    if (viaPhone) res.setHeader('set-cookie', `${res.getHeader('set-cookie')}; Secure`);
    return send(res, 200, OK);
  }
  if (route === 'POST /api/link') {
    const body = await readJson(req, 10_000);
    return send(res, 200, body.email === undefined ? addComputer(body, req.open) : await addComputerAs(body, req.open));
  }
  const [, computer, rest] = /^\/pc\/(\d+)(\/api\/.*)$/.exec(path) ?? [];
  if (!computer && !Object.hasOwn(signedIn, route)) throw new UserError(404, 'Not found.');
  const user = sessionUser(req);
  if (!user) throw new UserError(401, 'Sign in to continue.');
  if (computer) return forward(req, res, user, computer, rest + url.search);
  if (!ANYONE.has(route)) needsHere(user);
  return signedIn[route](req, res, user, query);
}

// Other programs may offer an upgrade such as h2c; it is ignored and they get a normal answer. Needs Node 24.9, older ones refuse it.
export const server = createServer({ shouldUpgradeCallback: (req) => req.url === '/api/link' }, (req, res) => {
  res.setHeader('content-security-policy', "default-src 'self'; img-src 'self' data:; media-src 'self' blob:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
  res.setHeader('x-content-type-options', 'nosniff');
  res.setHeader('referrer-policy', 'no-referrer');
  handle(req, res).catch((e) => {
    if (res.destroyed) return;
    if (!(e instanceof UserError)) console.error(e);
    if (res.headersSent) return res.destroy();
    const message = e instanceof UserError ? e.message : 'Something went wrong. The terminal running Titanium shows the details.';
    // Same shape as OpenAI errors, so API clients can show the message.
    send(res, e.status ?? 500, { error: { message } });
  });
});

// Only other computers connect this way.
server.on('upgrade', (req, socket, head) => {
  socket.on('error', () => {});
  try {
    checkSource(req);
    if (req.method !== 'GET' || req.url !== '/api/link' || req.headers.upgrade.toLowerCase() !== 'titanium') throw new UserError(400, 'Unknown upgrade.');
    acceptComputer(req, socket, head);
  } catch (e) {
    if (!(e instanceof UserError)) console.error(e);
    const status = e.status ?? 500;
    socket.end(`HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`, () => socket.destroy());
  }
});

const listen = () => server.listen(PORT, '127.0.0.1');
let waits = 0; // the port can stay taken for a moment after the older one has stopped
server.on('error', async (e) => {
  if (e.code === 'EADDRINUSE') {
    if (!waits && await stopOlder(PORT)) {
      console.log(`Stopped the Titanium that already ran on port ${PORT}.`);
      waits = 20;
    }
    if (waits-- > 0) return setTimeout(listen, 250);
  }
  console.error(e.code === 'EADDRINUSE' ? `Port ${PORT} is used by another program. Close it, or set PORT to another number.` : e);
  process.exit(1);
});
server.on('listening', () => {
  console.log(`Titanium is running at http://localhost:${server.address().port}`);
  startLink(server.address().port);
  startLibrary();
  testWhenFree(complete);
  startTasks(isQuiet, runTask);
  // Copies that were left when Titanium was stopped during a backup.
  readdir(DATA).then((names) => Promise.all(names.filter((n) => /^backup-[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\.db/.test(n)).map((n) => rm(join(DATA, n), { force: true })))).catch(console.error);
});
listen();
