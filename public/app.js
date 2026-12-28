import { startGlass } from './glass.js';
import { lines } from './lines.js';
import { el, markdown } from './markdown.js';
import { record } from './mic.js';
import { applyLook, connectCard, drawComputers, drawSettingsMenu, drawSettingsPage, drawSpeech, notifyDone, paramFields, readAloud, redraw, speechLanguage, thinkingOptions } from './settings.js';
import { tour } from './tour.js';

const $ = (id) => document.getElementById(id);
// Memory and disks the way Windows and the shops count them: 16 GB is 16 x 1024 x 1024 x 1024 bytes. Files are counted as on Hugging Face.
const room = (bytes) => bytes / 2 ** 30;
const whole = (bytes) => `${Math.round(room(bytes))} GB`;
const size = (bytes) => (bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.round(bytes / 1e6)} MB`);
const count = new Intl.NumberFormat('en', { notation: 'compact' });

let hub; // latest /api/computers: the signed-in user and the computers they can use
let place = null; // the chosen computer: 'here', the id of a connected one, or null
let visit = 0; // goes up on every switch, so late answers from the last computer can be told apart
let state; // latest /api/state of the chosen computer, undefined until it has answered
let chatId = null;
let params = {}; // settings of the open chat
let answering = null; // AbortController while the model writes
let signingUp = false;
let joining = false; // setting up with an account from another computer
let pollTimer;
let chromeOn = localStorage.chromeOn ?? ''; // the computer whose Chrome the model may use, '' for none

// The account and the list of computers live on the address you opened, everything else on the chosen computer.
const ON_HUB = /^\/api\/(signin|signup|setup|signout|join|password|profile|computers)\b/;
const on = (id, url) => (id === null || id === 'here' ? url : `/pc/${id}${url}`);
const at = (url) => (ON_HUB.test(url) ? url : on(place, url));

async function api(route, body) {
  const [method, url] = route.split(' ');
  const started = visit;
  try {
    return await request(method, at(url), body);
  } finally {
    // Overrides both the answer and the error; attempt() stays quiet about it.
    if (started !== visit && !ON_HUB.test(url)) throw Object.assign(new Error('You switched to another computer.'), { stale: true });
  }
}

async function request(method, url, body, signal) {
  const res = await fetch(url, {
    method, signal,
    ...(body && (ArrayBuffer.isView(body) ? { body } : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } })),
  }).catch((e) => { throw signal?.aborted ? e : new Error('Titanium is not running. Start it again, then reload this page.'); });
  const data = await res.json().catch((e) => { throw signal?.aborted ? e : new Error('Titanium did not answer. Check that it is still running, then reload this page.'); });
  if (res.ok) return data;
  if (res.status === 401 && hub && !url.startsWith('/pc/')) {
    if ($('prompt').value.trim()) sessionStorage.draft = JSON.stringify([hub.user?.email, $('prompt').value]); // the text comes back after signing in
    location.reload();
  }
  throw new Error(data.error.message);
}

let toastTimer;
function toast(message) {
  $('toast').textContent = message;
  $('toast').showPopover();
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $('toast').hidePopover(), 7000);
}
// Runs an action and shows its error, if any.
const attempt = (action) => async (event, ...rest) => {
  event?.preventDefault?.();
  try { await action(event, ...rest); } catch (e) { if (!e.stale) toast(e.message); }
};
const button = (label, action, props = {}) => el('button', { type: 'button', textContent: label, onclick: attempt(action), ...props });

// The browser may run `update` late, so only use this for switching pages, never for clearing a chat.
function change(update) {
  if (!document.startViewTransition || matchMedia('(prefers-reduced-motion: reduce)').matches) return update();
  const { ready, updateCallbackDone } = document.startViewTransition(update);
  ready.catch(() => {}); // no animation in a hidden tab
  return updateCallbackDone;
}

/* Sign in */

function showAuth({ firstRun, signups }) {
  signingUp = firstRun;
  joining = false;
  const draw = () => {
    $('auth-title').textContent = joining ? 'Use the account you have' : firstRun ? 'Set up Titanium' : signingUp ? 'Create an account' : 'Sign in to Titanium';
    $('auth-hint').textContent = joining ? 'Sign in with the same email and password as on your other computer. You can then choose between your computers at that address.' : firstRun ? 'The first account is the admin. It is stored only on this computer.' : '';
    $('name-field').hidden = !signingUp;
    $('auth-form').name.disabled = !signingUp;
    $('address-field').hidden = $('auth-form').address.disabled = !joining;
    $('auth-join').hidden = !firstRun;
    $('auth-join').textContent = joining ? 'Create a new account instead' : 'I already have an account on another computer';
    $('auth-form').password.autocomplete = signingUp ? 'new-password' : 'current-password';
    $('auth-submit').textContent = joining ? 'Sign in and connect' : signingUp ? 'Create account' : 'Sign in';
    $('auth-switch').textContent = signingUp ? 'Sign in instead' : 'Create an account';
    $('auth-switch').hidden = firstRun || !signups;
    $('auth-problem').textContent = '';
    showPassword(false);
  };
  const showPassword = (on) => {
    $('auth-form').password.type = on ? 'text' : 'password';
    $('auth-show').checked = on;
  };
  $('auth-show').onchange = () => showPassword($('auth-show').checked);
  $('auth-join').onclick = () => { joining = !joining; signingUp = !joining; draw(); };
  $('auth-switch').onclick = () => { signingUp = !signingUp; draw(); };
  $('auth-form').onsubmit = async (event) => {
    event.preventDefault();
    $('auth-submit').disabled = true;
    try {
      await api(`POST /api/${joining ? 'join' : signingUp ? 'signup' : 'signin'}`, Object.fromEntries(new FormData($('auth-form'))));
      $('auth-form').reset();
      await showApp();
    } catch (e) {
      $('auth-problem').textContent = e.message;
    }
    $('auth-submit').disabled = false;
  };
  draw();
  $('auth').hidden = false;
}

async function showApp() {
  hub = await api('GET /api/computers');
  await change(() => {
    $('auth').hidden = true;
    $('app').hidden = false;
  });
  if (location.hash === '#choose') { // comes from one of the computers, to pick another
    localStorage.removeItem('computer');
    history.replaceState(null, '', '/');
  }
  await enter(remembered());
  const [email, text] = JSON.parse(sessionStorage.draft ?? '[]');
  delete sessionStorage.draft;
  if (text && email === hub.user?.email && !$('prompt').value) $('prompt').value = text;
}

/* Computers */

const choices = () => [...(hub.here ? [{ id: 'here', name: hub.here.name, online: true }] : []), ...hub.computers.map((c) => ({ ...c, id: String(c.id) }))];
const current = () => choices().find((c) => c.id === place);
const placeName = () => (place === 'here' ? 'this computer' : current()?.name ?? 'that computer');
const hubAdmin = () => place === 'here' && hub.user.role === 'admin';
function remembered() {
  const all = choices();
  return (all.find((c) => c.id === localStorage.computer) ?? (all.length === 1 ? all[0] : null))?.id ?? null;
}

// Leaves the old computer completely, then opens the new one. `stay` keeps an open settings page.
async function enter(id, stay = false) {
  visit++;
  if (answering) {
    answering.abort();
    setAnswering(null);
  }
  if (recording) {
    recording.stop().catch(() => {});
    recording = null;
    clearTimeout(recordTimer);
    drawMic('Speak');
  }
  place = id;
  if (id) localStorage.computer = id;
  state = undefined;
  chatId = null;
  if (!id) usePictures([]);
  searchRun++;
  document.body.dataset.heat = 'cold';
  for (const name of ['chats', 'messages', 'model', 'local', 'results', 'engine', 'search-note']) $(name).replaceChildren();
  delete $('local').dataset.drawn;
  delete $('engine').dataset.error;
  drawHub();
  drawPlace();
  if (stay) drawSettingsMenu(toolbox, openSettings);
  else showPage('place');
  await refresh().catch(() => {}); // drawPlace() shows the problem, and the next poll tries again
}

function drawHub() {
  const all = choices();
  const now = current();
  $('account-name').textContent = hub.user.name;
  $('switcher').hidden = all.length < 2 && !hub.link;
  redraw($('computer'), [place, all, hub.link], () => [
    ...(now ? [] : [new Option('Choose a computer', '')]),
    ...all.map((c) => new Option(c.online ? c.name : `${c.name} (offline)`, c.id)),
    ...(hub.link ? [new Option('My other computers…', 'link')] : []),
  ]);
  $('computer').value = place ?? '';
  $('offline').hidden = !now || now.online;
  $('offline').textContent = now && !now.online ? `${now.name} is not connected. Turn it on and start Titanium there.` : '';
  for (const b of document.querySelectorAll('[data-admin]')) b.hidden = !hubAdmin();
  for (const b of document.querySelectorAll('[data-computer]')) b.hidden = !state;
  drawComputers(toolbox);
  drawPlaces();
}

const chromePlace = () => choices().find((c) => c.id === chromeOn);

// The button by the message field, and the list it opens: one computer for the model, one for Chrome.
const chromes = {}; // computer -> what it says about its Chrome
function drawPlaces() {
  const all = choices();
  const chrome = chromePlace();
  $('open-places').classList.toggle('chrome', !!chrome);
  $('open-places').querySelector('span').textContent = (current()?.name ?? '') + (chrome ? chrome.id === place ? ' with Chrome' : `, Chrome on ${chrome.name}` : '');
  $('open-places').setAttribute('aria-label', `Computers: ${$('open-places').textContent}`);
  if (!$('places').matches(':popover-open')) return;
  const row = (group, id, name, about, checked, disabled, choose) => {
    const input = el('input', { type: 'radio', name: group, checked, disabled, onchange: choose });
    input.dataset.key = `${group} ${id}`;
    return el('label', {}, input, el('span', { className: 'what' }, name, ...(about ? [el('span', { className: 'quiet' }, ` ${about}`)] : [])));
  };
  redraw($('places'), [place, chromeOn, all, chromes, hub.link], () => [
    el('fieldset', {}, el('legend', {}, 'The model runs on'),
      ...all.map((c) => row('model-on', c.id, c.name, c.online ? '' : 'Offline', c.id === place, !c.online, () => { $('places').hidePopover(); enter(c.id); }))),
    el('fieldset', {}, el('legend', {}, 'The model may use Chrome on'),
      row('chrome-on', 'none', 'No computer', '', !chrome, false, () => useChromeOn('')),
      ...all.map((c) => {
        const about = !c.online ? 'Offline' : chromes[c.id] === undefined ? 'Checking' : chromes[c.id];
        return row('chrome-on', c.id, c.name, about, c.id === chromeOn, !!about, () => useChromeOn(c.id));
      })),
    ...(hub.link ? [button('My other computers', () => { location.href = `${hub.link}/#choose`; })] : []),
    button('Computer settings', () => { $('places').hidePopover(); enterSettings('computers'); }),
  ]);
}
function useChromeOn(id) {
  chromeOn = localStorage.chromeOn = id;
  drawPlaces();
  if (id) toast('The model can now open and read web pages there. It clicks and types there without asking.');
}
async function checkChromes() {
  await Promise.all(choices().filter((c) => c.online).map(async (c) => {
    try {
      const { on: allowed, found } = await request('GET', on(c.id, '/api/chrome'));
      chromes[c.id] = !allowed ? 'Turned off there. Turn it on at that computer, under Settings, Computers.' : !found ? 'Chrome is not installed there.' : '';
    } catch {
      chromes[c.id] = 'Cannot be used. It needs the newest Titanium and your account as admin there.';
    }
  }));
  drawPlaces();
}

// Carries out one step in Chrome and hands the page back to the model.
async function chromeStep({ id, name, args }, target, seen, signal) {
  let result;
  try {
    result = await request('POST', on(target, '/api/chrome'), { name, args: { ...args, page: seen.page } }, signal);
    Object.assign(seen, result);
  } catch (e) {
    result = { text: `It failed: ${e.message}` };
  }
  if (!signal.aborted) await api('POST /api/tool', { id, result: { text: result.text } });
}

// The page for when no computer is open: choose one, connect one, or wait for one.
function drawPlace(problem) {
  const all = choices();
  const now = current();
  const others = all.filter((c) => c.id !== place);
  $('place-title').textContent = !all.length ? 'Connect your computer' : !now ? 'Choose a computer' : now.online ? `Opening ${now.name}` : `${now.name} is not connected`;
  redraw($('place-body'), [place, all, problem], () => [
    ...(!all.length ? [el('p', {}, 'Titanium answers on your own computer, and your account has none yet.'), connectCard(toolbox), el('p', { className: 'quiet' }, `To chat on the computer behind this address instead, ask its admin to turn on “May use this computer” for you, under Settings, Users.`)] : []),
    ...(now && !now.online ? [el('p', {}, 'Turn it on and start Titanium there. It opens here by itself when it is ready.')] : []),
    ...(problem ? [el('p', { className: 'problem', role: 'alert' }, problem)] : []),
    ...(others.length && (!now?.online || problem) ? [el('ul', { className: 'panel rows' }, ...others.map((c) => {
      const open = button('Open', () => enter(c.id));
      open.dataset.key = c.id;
      open.setAttribute('aria-label', `Open ${c.name}`);
      return el('li', {}, el('div', { className: 'what' }, el('strong', {}, c.name), el('span', { className: 'quiet' }, c.online ? 'Online' : 'Offline')), open);
    }))] : []),
  ]);
}

/* State: engine, downloads, loaded model */

async function refresh() {
  clearTimeout(pollTimer);
  const started = visit;
  try {
    hub = await api('GET /api/computers');
    if (started !== visit) return;
    if (!current()) { // none chosen yet, or it was removed
      const next = remembered();
      if (next || place) return await enter(next, !$('settings').hidden && /^(computers|profile)$/.test($('settings').dataset.page));
    }
    drawHub();
    if (!current()?.online) {
      if (!state) drawPlace();
      return;
    }
    const latest = await api('GET /api/state');
    const chats = state ? null : await api('GET /api/chats');
    const first = !state;
    state = latest;
    drawState();
    if (first) arrive(chats);
  } catch (e) {
    if (started === visit && !state) drawPlace(e.message);
    throw e;
  } finally {
    const busy = state && current()?.online && (state.engine.status === 'installing' || state.speech.status === 'installing' || Object.keys(MAKERS).some((k) => state[k]?.status === 'installing') || state.loading || state.models.some((m) => /downloading|verifying/.test(m.status)));
    if (started === visit) {
      clearTimeout(pollTimer);
      pollTimer = setTimeout(() => refresh().catch(() => {}), busy ? 700 : state ? 10_000 : 3000);
    }
  }
}

async function firstTour() {
  if (localStorage.toured) return;
  localStorage.toured = '1'; // kept per browser, because a phone looks different
  await document.activeViewTransition?.finished.catch(() => {}); // the page is not in place before that
  await tour();
}

function arrive(chats) {
  const started = visit;
  drawHub();
  drawChats(chats);
  if (!$('settings').hidden) {
    clearChat();
    return drawSettingsMenu(toolbox, openSettings);
  }
  newChat();
  firstTour().then(() => { if (started === visit && !state?.models.some((m) => m.status === 'ready')) openModels(); });
}
const act = (route, body) => async () => { await api(route, typeof body === 'function' ? body() : body); await refresh(); };

function drawState() {
  if (!state) return;
  const admin = state.user.role === 'admin';
  const ready = state.models.filter((m) => m.status === 'ready');
  document.body.dataset.heat = answering || state.loading ? 'hot' : state.loaded ? 'warm' : 'cold';

  const select = $('model');
  const ids = [...ready.map((m) => m.id), ...readyMakers()].join();
  if (select.dataset.ids !== ids || !select.options.length) {
    const wanted = select.value || localStorage.model;
    select.dataset.ids = ids;
    select.replaceChildren(el('button', {}, el('selectedcontent')), ...(ready.length ? ready.map((m) => new Option(m.id.slice(m.id.indexOf('/') + 1) + (m.ollama ? ' (Ollama)' : ''), m.id)) : [new Option('No models yet', '')]), ...readyMakers().map((k) => new Option(MAKERS[k].option, state[k].id)));
    if ([...select.options].some((o) => o.value === wanted)) select.value = wanted;
  }
  drawMode();
  $('open-hardware').hidden = !hubAdmin();
  if (localStorage.hardware && hubAdmin() && !$('hardware-panel').matches(':popover-open') && matchMedia('(min-width: 761px)').matches) showHardware(true); // it was open last time
  $('unload').hidden = !admin || !(state.loaded || state.loading) || !!answering;

  $('ollama').hidden = !hubAdmin() || state.models.some((m) => m.ollama);
  const gpu = state.gpus[0];
  $('hardware').textContent = `${place === 'here' ? 'This computer' : placeName()} has ${whole(state.memory)} of memory${gpu ? ` and ${gpu.name} with ${whole(gpu.memory)}` : ''}.`;

  drawSpeech(toolbox);
  Object.keys(MAKERS).forEach(drawMaker);

  const engine = $('engine');
  engine.hidden = state.engine.status === 'ready';
  if (state.engine.status === 'installing') {
    engine.replaceChildren(el('h2', {}, 'Installing the engine'), progress('Engine', state.engine.done, state.engine.total));
  } else if (!engine.hidden && engine.dataset.error !== String(state.engine.error)) {
    engine.replaceChildren(
      el('h2', {}, 'Install the engine first'),
      el('p', {}, state.engine.error ?? `Titanium runs models with llama.cpp, a free engine. The download is ${size(state.engine.total)} from GitHub.`),
      ...(hubAdmin() ? [button('Install engine', act('POST /api/engine'), { className: 'primary' })] : [el('p', {}, place === 'here' ? 'Ask the admin to install it.' : `Install it in Titanium on ${placeName()}.`)]),
    );
  }
  engine.dataset.error = state.engine.status === 'installing' ? '' : String(state.engine.error);

  const local = JSON.stringify([state.models, state.loaded, state.loading]);
  if ($('local').dataset.drawn !== local) {
    const focused = document.activeElement?.dataset?.key;
    $('local').dataset.drawn = local;
    $('local').replaceChildren(...(state.models.length ? [el('ul', { className: 'panel' }, ...state.models.map((m) => localRow(m, admin)))] : []));
    // Redrawing during a download must not take the keyboard focus away.
    if (focused) $('local').querySelector(`[data-key="${CSS.escape(focused)}"]`)?.focus();
  }
  document.querySelectorAll('[data-variant]').forEach((b) => {
    const have = state.models.find((m) => m.id === b.dataset.variant);
    b.disabled = !!have;
    b.textContent = !have ? 'Download' : have.status === 'ready' ? 'Downloaded' : 'Added';
  });
}

// Pictures need a description and a shape; thinking and added pictures do nothing there.
const MAKERS = {
  images: { title: 'Make pictures', option: 'Make pictures (Z-Image-Turbo)', what: 'picture', about: 'Z-Image-Turbo makes pictures from words', needs: 8 },
  videos: { title: 'Make videos', option: 'Make videos (FastWan 2.2)', what: 'video', about: 'FastWan 2.2 makes videos of 5 seconds, without sound, from words', needs: 12 },
};
const readyMakers = () => Object.keys(MAKERS).filter((k) => state?.[k]?.status === 'ready'); // a computer with an older Titanium does not say
const drawing = () => readyMakers().find((k) => $('model').value === state[k].id);
function drawMode() {
  const on = drawing();
  $('think').hidden = $('add-picture').hidden = !!on;
  $('shaping').hidden = !on;
  $('tools').hidden = !!on || !state?.user.tools;
  $('prompt').placeholder = on ? `Describe a ${MAKERS[on].what}` : 'Write a message';
}
function drawMaker(key) {
  const maker = state[key];
  const { title, what, about, needs } = MAKERS[key];
  const box = $(key);
  box.hidden = !maker || maker.status === 'ready';
  const now = JSON.stringify([maker, hubAdmin(), placeName()]);
  if (box.hidden || box.dataset.drawn === now) return;
  box.dataset.drawn = now;
  box.replaceChildren(el('h2', {}, title), ...(maker.status === 'installing'
    ? [el('p', {}, `Downloading ${size(maker.done)} of ${size(maker.total)}`), progress(title, maker.done, maker.total)]
    : [el('p', {}, maker.error ?? `${about} on ${place === 'here' ? 'this computer' : placeName()}. The download is ${size(maker.total)} from GitHub and Hugging Face, and it works best with ${needs} GB of graphics memory or more.`),
      hubAdmin() ? button(`Install ${what} maker`, act(`POST /api/${key}`)) : el('p', {}, place === 'here' ? 'Ask the admin to install it.' : `Install it in Titanium on ${placeName()}.`)]));
}

/* Hardware: how busy the computer is, in a panel that stays open while you chat */

let meterTimer;
function meter(name, percent, value, note) {
  const bar = progress(name, percent, 100);
  bar.setAttribute('aria-valuetext', value);
  return el('div', { className: 'meter' }, el('div', {}, el('span', {}, name), el('span', { className: 'value' }, value)), bar, ...(note ? [el('span', { className: 'quiet' }, note)] : []));
}
const share = (name, { used, total }, note) => meter(name, 100 * used / total, `${room(used).toFixed(1)} of ${whole(total)}`, note);
async function drawHardware() {
  clearTimeout(meterTimer);
  const panel = $('hardware-panel');
  if (!panel.matches(':popover-open')) return;
  if (!hubAdmin()) return showHardware(false); // another computer was chosen, or the admin role was taken away
  try {
    const now = document.hidden ? null : await api('GET /api/hardware');
    if (now) {
      const loaded = state?.loaded;
      $('meters').replaceChildren(
        ...now.gpus.flatMap((g) => [
          meter('Graphics card', g.busy ?? 0, g.busy === null ? 'Not known' : `${g.busy}%`, [g.name, g.heat !== null && `${Math.round(g.heat)} °C`, g.power !== null && `${Math.round(g.power)} W`].filter(Boolean).join(', ')),
          ...(g.total ? [share('Video memory', g, loaded ? `Holds ${loaded.split('/').at(-1)}` : 'No chat model loaded')] : [])]),
        meter('Processor', now.processor, `${now.processor}%`),
        share('Memory', now.memory),
        share('Disk', now.disk, `${whole(now.disk.total - now.disk.used)} free for models`));
    }
  } catch (e) {
    $('meters').replaceChildren(el('p', { className: 'problem' }, e.message));
  }
  meterTimer = setTimeout(drawHardware, 2000);
}
function showHardware(on) {
  $('hardware-panel').togglePopover(on);
  $('open-hardware').setAttribute('aria-expanded', on);
  localStorage.hardware = on ? '1' : '';
  drawHardware();
}

function progress(label, done, total) {
  const bar = el('progress', { max: total, value: done });
  bar.setAttribute('aria-label', label);
  return bar;
}

function localRow(m, admin) {
  const q = encodeURIComponent(m.id);
  const text = {
    ready: m.ollama ? `${size(m.size)}, ${state.loaded === m.id ? 'in memory in Ollama' : 'runs in Ollama'}` : state.loaded === m.id ? `${size(m.size)}, in memory` : state.loading === m.id ? `${size(m.size)}, loading` : size(m.size),
    downloading: `${size(m.done)} of ${size(m.size)}`,
    verifying: 'Checking the file',
    paused: `Paused at ${size(m.done)} of ${size(m.size)}`,
    error: m.error,
  }[m.status];
  const keyed = (name, b) => { b.dataset.key = `${name} ${m.id}`; return b; };
  const actions = [];
  if (admin) {
    if (m.status === 'downloading') actions.push(keyed('toggle', button('Pause', act(`POST /api/models/pause?id=${q}`))));
    if (m.status === 'paused' || m.status === 'error') actions.push(keyed('toggle', button('Resume', act(`POST /api/models/resume?id=${q}`))));
  }
  if (m.status === 'ready') {
    actions.push(keyed('toggle', button('Chat', () => { newChat(); $('model').value = m.id; localStorage.model = m.id; drawMode(); })));
  }
  if (admin) {
    actions.push(keyed('delete', button(m.ollama ? 'Remove' : 'Delete', async () => {
      if (confirm(m.ollama ? `Remove ${m.id} from Titanium? It stays in Ollama.` : `Delete ${m.id} from ${placeName()}? You can download it again later.`)) await act(`DELETE /api/models?id=${q}`)();
    })));
  }
  return el('li', {},
    el('div', { className: 'what' }, el('strong', {}, m.id), el('span', { className: m.status === 'error' ? 'problem' : 'quiet' }, text),
      ...(/downloading|verifying|paused/.test(m.status) ? [progress(m.id, m.done, m.size)] : [])),
    el('div', { className: 'actions' }, ...actions));
}

/* Hugging Face */

// The weights plus roughly 1.5 GB for the conversation and buffers.
// shortcut: an estimate from file size; integrated graphics share memory and can be counted twice.
function fit(bytes, disk) {
  const need = bytes + 1.5e9;
  const vram = state.gpus[0]?.memory ?? 0;
  if (need <= vram) return ['good', 'Fits on your graphics card'];
  const limit = /Mac/.test(navigator.platform) ? state.memory * 0.8 : vram * 0.9 + state.memory * 0.6; // Macs share one memory
  if (need <= limit) return ['slow', vram ? 'Runs partly on the processor, slower' : 'Runs on the processor'];
  if (disk) return ['slow', 'Bigger than memory: runs from the disk, very slow'];
  return ['bad', 'Too big for this computer'];
}

let searchRun = 0;
async function search(query) {
  query = query.replace(/^https?:\/\/(www\.)?(huggingface\.co|hf\.co)\//, ''); // a pasted link
  const run = ++searchRun;
  $('search-note').textContent = 'Searching…';
  try {
    const found = await api(`GET /api/search?q=${encodeURIComponent(query)}`);
    if (run !== searchRun) return;
    $('search-note').textContent = !query ? 'Popular models from ggml-org, the makers of the engine.'
      : found.length ? '' : `No chat models match “${query}”. Try a shorter name.`;
    $('results').replaceChildren(...found.map(resultRow));
  } catch (e) {
    if (run === searchRun) $('search-note').textContent = e.message;
  }
}

function resultRow({ repo, downloads, likes }) {
  const list = el('ul', { className: 'variants' });
  const [owner, name] = repo.split('/');
  const details = el('details', {},
    el('summary', {}, el('strong', {}, name), el('span', { className: 'quiet' }, `${owner}, ${count.format(downloads)} downloads, ${count.format(likes)} likes`)), list);
  details.ontoggle = attempt(async () => {
    if (!details.open || list.childElementCount) return;
    list.replaceChildren(el('li', { className: 'quiet' }, 'Finding versions…'));
    try {
      const variants = await api(`GET /api/variants?repo=${encodeURIComponent(repo)}`);
      list.replaceChildren(...variants.map((v) => {
        const [kind, words] = fit(v.size, v.disk);
        const get = button('Download', async () => { await act('POST /api/models', { repo, id: v.id })(); $('models').querySelector('.scroll').scrollTo({ top: 0, behavior: 'smooth' }); });
        get.dataset.variant = v.id;
        get.setAttribute('aria-label', `Download ${v.label}`);
        get.hidden = state.user.role !== 'admin';
        return el('li', {}, el('strong', {}, v.label), el('span', {}, size(v.size)), el('span', { className: `fit ${kind}` }, words), get);
      }));
      if (!variants.length) list.replaceChildren(el('li', {}, 'This page has no model files Titanium can run.'));
      drawState();
    } catch (e) {
      list.replaceChildren();
      details.open = false;
      throw e;
    }
  });
  return el('li', {}, details);
}

function openModels() {
  showPage('models');
  if (!$('results').childElementCount) search('');
}

/* Chat */

function showPage(name) {
  if (!state && name !== 'settings') name = 'place'; // no computer is open
  $('place').hidden = name !== 'place';
  $('chat').hidden = name !== 'chat';
  $('models').hidden = name !== 'models';
  $('settings').hidden = name !== 'settings';
  $('open-models').toggleAttribute('aria-current', name === 'models');
  $('side-settings').hidden = name !== 'settings';
  $('side-main').hidden = name === 'settings';
  document.body.classList.remove('menu-open');
}

function drawChats(chats) {
  $('chats').replaceChildren(...chats.map(({ id, title }) => {
    const open = button(title, () => openChat(id), { className: 'row', title });
    open.toggleAttribute('aria-current', id === chatId);
    const remove = button('', async () => {
      if (!confirm(`Delete the chat “${title}”? This cannot be undone.`)) return;
      if (id === chatId) newChat();
      await api(`DELETE /api/chat?id=${id}`);
      drawChats(await api('GET /api/chats'));
    }, { className: 'icon', title: 'Delete', innerHTML: '<svg><use href="#i-delete"/></svg>' });
    remove.setAttribute('aria-label', `Delete ${title}`);
    const archive = button('', async () => {
      await api(`POST /api/chat/archive?id=${id}`, { archived: true });
      if (id === chatId) newChat();
      await markChat();
    }, { className: 'icon', title: 'Archive', innerHTML: '<svg><use href="#i-archived"/></svg>' });
    archive.setAttribute('aria-label', `Archive ${title}`);
    return el('li', {}, open, el('div', { className: 'row-tools' }, archive, remove));
  }));
}
const markChat = () => api('GET /api/chats').then(drawChats);

const hello = () => el('h1', { className: 'hello' }, 'What do you want to know?');

function clearChat() {
  answering?.abort();
  opening++;
  leaveChat();
  chatId = null;
  useParams(state.user.params);
  $('chats').querySelectorAll('[aria-current]').forEach((b) => b.removeAttribute('aria-current'));
  $('messages').replaceChildren(hello());
}
function newChat() {
  if (!state) return showPage('place');
  clearChat();
  showPage('chat');
  $('prompt').focus();
}

// Pictures get their height when they are drawn, and the end of the chat moves down with it.
async function goToEnd() {
  const drawn = Promise.all([...$('messages').querySelectorAll('img, video')].map((i) => (i.decode ? i.decode().catch(() => {}) : i.readyState || new Promise((done) => { i.onloadedmetadata = i.onerror = done; }))));
  await Promise.race([drawn, new Promise((done) => { setTimeout(done, 3000); })]); // some phones load a video only when it is played
  $('scroll').scrollTop = $('scroll').scrollHeight;
}

let opening = 0; // goes up when another chat is opened or written in, so one that opens late stays away
async function openChat(id) {
  answering?.abort();
  const mine = ++opening;
  const chat = await api(`GET /api/chat?id=${id}`);
  if (mine !== opening) return;
  leaveChat();
  chatId = id;
  showPage('chat');
  if ([...$('model').options].some((o) => o.value === chat.model)) $('model').value = chat.model;
  drawMode();
  useParams(chat.params);
  $('messages').replaceChildren();
  for (const m of chat.messages) addMessage(m.role).show(m.content, m.reasoning, m.images);
  await goToEnd();
  await markChat();
}

const videos = new Map(); // the video as base64 -> its address, which holds memory until it is given back
function leaveChat() {
  window.speechSynthesis?.cancel();
  for (const src of videos.values()) URL.revokeObjectURL(src);
  videos.clear();
}

let pictures = []; // JPEG as base64, sent with the next message
// Shows a picture or a video the model made. A WebM file starts with these letters in base64.
function made(data) {
  if (!data.startsWith('GkXf')) return el('a', { href: `data:image/jpeg;base64,${data}`, download: 'titanium.jpg', title: 'Save picture' }, picture(data, 'Picture made for you'));
  if (!videos.has(data)) videos.set(data, URL.createObjectURL(new Blob([Uint8Array.from(atob(data), (c) => c.charCodeAt(0))], { type: 'video/webm' }))); // phones do not play a data address
  const src = videos.get(data);
  return el('div', {}, el('video', { src, controls: true, loop: true, muted: true, playsInline: true, ariaLabel: 'Video made for you' }), el('a', { href: src, download: 'titanium.webm' }, 'Save video'));
}
const picture = (data, alt) => el('img', { src: `data:image/jpeg;base64,${data}`, alt });
function usePictures(list) {
  pictures = list;
  $('pictures').hidden = !list.length;
  $('pictures').replaceChildren(...list.map((data, i) => {
    const remove = el('button', { type: 'button', title: 'Remove' }, picture(data, `Remove picture ${i + 1}`));
    remove.onclick = () => usePictures(pictures.filter((_, n) => n !== i));
    return remove;
  }));
}
// Made smaller here, so a photo from a phone does not fill the model's context or the database.
async function addPictures(files) {
  for (const file of files) {
    if (pictures.length >= 4) throw new Error('A message can have at most 4 pictures.');
    const image = await createImageBitmap(file).catch(() => { throw new Error(`${file.name} is not a picture this browser can open.`); });
    const scale = Math.min(1, 1536 / Math.max(image.width, image.height));
    const canvas = el('canvas', { width: Math.max(1, Math.round(image.width * scale)), height: Math.max(1, Math.round(image.height * scale)) });
    const pen = canvas.getContext('2d');
    pen.fillStyle = '#fff'; // JPEG has no transparency
    pen.fillRect(0, 0, canvas.width, canvas.height);
    pen.drawImage(image, 0, 0, canvas.width, canvas.height);
    usePictures([...pictures, canvas.toDataURL('image/jpeg', .85).split(',')[1]].slice(0, 4));
  }
  $('prompt').focus();
}

function addMessage(role) {
  let source = '';
  $('messages').querySelector('.hello')?.remove();
  const body = el('div', { className: 'body' });
  const thoughts = el('div', { className: 'body' });
  const thinking = el('details', { className: 'thinking', hidden: true }, el('summary', {}, 'Reasoning'), thoughts);
  const copy = button('Copy', async () => {
    await navigator.clipboard.writeText(source);
    copy.textContent = 'Copied';
    setTimeout(() => { copy.textContent = 'Copy'; }, 1500);
  });
  const speak = button('Read aloud', () => readAloud(body.innerText, speak));
  const tools = el('div', { className: 'answer-tools', hidden: true }, copy, ...(window.speechSynthesis ? [speak] : []));
  const node = el('article', { className: role }, thinking, body, tools);
  node.setAttribute('aria-label', role === 'user' ? 'You' : 'Model');
  $('messages').append(node);
  return {
    node,
    body,
    show(text, reasoning = '', images = []) {
      thinking.hidden = !reasoning.trim();
      if (reasoning) thoughts.replaceChildren(markdown(reasoning));
      if (role === 'user') body.replaceChildren(...images.map((i) => picture(i, 'Picture you sent')), text);
      else {
        source = text;
        tools.hidden = !text;
        body.replaceChildren(...images.map(made), markdown(text));
      }
    },
  };
}

function setAnswering(abort) {
  answering = abort;
  $('send').setAttribute('aria-label', abort ? 'Stop' : 'Send');
  $('send').querySelector('use').setAttribute('href', abort ? '#i-stop' : '#i-send');
  drawState();
}

const ASKS = { write_file: 'Write this file?', delete_file: 'Move this to the recycle bin?', move_file: 'Move this?', run_command: 'Run this command?', make_tool: 'Make this new tool?' };
const DOING = { chrome_open: 'Opening', chrome_read: 'Reading', chrome_click: 'Clicking', chrome_type: 'Typing in', chrome_back: 'Going back' };

// Shows what the model wants to do, word for word, and waits for the person.
function askTool({ id, name, args, code }, node) {
  const card = el('div', { className: 'panel ask' });
  const choose = (choice) => async () => { await api('POST /api/tool', { id, choice }); card.remove(); };
  const show = Object.entries(args).map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v, null, 2)}`).join('\n');
  card.setAttribute('role', 'group');
  card.setAttribute('aria-label', 'The model asks for permission');
  card.append(el('strong', {}, ASKS[name] ?? `Use the tool ${name}?`), ...(show ? [el('pre', {}, show)] : []), ...(code ? [el('pre', {}, code)] : []),
    el('div', { className: 'actions' }, button('Allow', choose('yes'), { className: 'primary' }), button('Refuse', choose('no'))));
  node.append(card);
  card.scrollIntoView({ block: 'nearest' });
}

function askQuestion({ id, question, options }, node) {
  const card = el('form', { className: 'panel ask' });
  const answer = async (text) => { await api('POST /api/tool', { id, result: { text } }); card.remove(); };
  const own = el('input', { required: true, maxLength: 2000, placeholder: options.length ? 'Or write your own answer' : 'Your answer' });
  own.setAttribute('aria-label', 'Your answer');
  card.setAttribute('aria-label', 'The model asks a question');
  card.append(el('strong', {}, question), ...(options.length ? [el('div', { className: 'actions' }, ...options.map((o) => button(o, () => answer(o))))] : []), own, el('div', { className: 'actions' }, el('button', { className: 'primary' }, 'Answer')));
  card.onsubmit = attempt(() => answer(own.value));
  node.append(card);
  card.scrollIntoView({ block: 'nearest' });
}

function showPlan({ steps, done }, node) {
  const list = el('ol', { className: 'panel plan' }, ...steps.map((s, i) => el('li', { className: i < done ? 'done' : '' }, s, ...(i < done ? [el('span', { className: 'quiet' }, ' Done')] : []))));
  list.setAttribute('aria-label', 'Plan');
  const old = node.querySelector('.plan');
  if (old) old.replaceWith(list); else node.prepend(list);
}

function noModel() {
  openModels();
  throw new Error(state.user.role === 'admin' ? 'Download a model first.' : 'There is no model here yet. Ask the admin to download one.');
}

// "/preload" loads the chosen model, "/preload qwen" the one with that in its name, so the first answer comes sooner.
async function preload(name) {
  const makers = readyMakers().map((k) => state[k].id);
  const models = [...$('model').options].filter((o) => o.value && !makers.includes(o.value));
  if (!models.length) noModel();
  const wanted = name.toLowerCase();
  const names = (o) => [o.value.replace(/^ollama\//, ''), o.text.replace(/ \(Ollama\)$/, '')].map((t) => t.toLowerCase()); // or "llama" would fit every model in Ollama
  const exact = models.filter((o) => names(o).includes(wanted) || [o.value, o.text].some((t) => t.toLowerCase() === wanted));
  const found = exact.length ? exact : models.filter((o) => (wanted ? names(o).some((t) => t.includes(wanted)) : o.selected));
  if (!found.length) throw new Error(wanted ? `No model has “${name}” in its name.` : 'Choose a chat model first, or write its name after /preload.');
  if (found.length > 1) throw new Error(`Write more of the name: ${found.map((o) => o.text).join(', ')}.`);
  const [{ value: model, text }] = found;
  $('model').value = localStorage.model = model;
  drawMode();
  $('prompt').value = '';
  toast(`Loading ${text} into memory…`);
  clearTimeout(toastTimer); // stays until it is done
  try { await api('POST /api/preload', { model }); } catch (e) {
    $('toast').hidePopover();
    throw place !== 'here' && /shared link/.test(e.message) ? new Error(`Titanium on ${placeName()} is too old for this. Update it there, or just send a message.`) : e;
  }
  toast(`${text} is ready.`);
  await refresh();
}

let sentAt = 0;
async function sendMessage() {
  if (answering) { if (Date.now() - sentAt > 500) answering.abort(); return; } // the second click of a double click is no Stop
  const content = $('prompt').value.trim();
  const command = /^\/preload(?:\s+(.+))?$/i.exec(content);
  if (command) return preload(command[1] ?? '');
  const model = $('model').value;
  const images = pictures;
  const maker = drawing();
  if (!content && !images.length) return;
  if (!model) noModel();

  opening++;
  sentAt = Date.now();
  const abort = new AbortController();
  const mine = addMessage('user');
  mine.show(content, '', images);
  const reply = addMessage('assistant');
  reply.body.replaceChildren(el('p', { className: 'quiet waiting' }, maker ? 'Getting ready to draw…' : state.drawing ? 'Waiting for a picture or a video to be finished…' : state.loaded === model ? 'Thinking…' : model.startsWith('ollama/') ? 'Waiting for Ollama…' : 'Loading the model into memory…'));
  $('prompt').value = '';
  usePictures([]);
  $('scroll').scrollTop = $('scroll').scrollHeight;
  setAnswering(abort);

  let text = '';
  let reasoning = '';
  let result = [];
  let doing = 'Thinking…';
  let frame = 0;
  let started = false;
  const target = chromePlace()?.id;
  const seen = {}; // the page in Chrome, as the model last saw it
  const paint = () => {
    frame = 0;
    const box = $('scroll');
    const atEnd = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
    reply.show(text, reasoning, result);
    if (!text) reply.body.replaceChildren(el('p', { className: 'quiet waiting' }, doing));
    if (atEnd) box.scrollTop = box.scrollHeight;
  };
  try {
    const res = await fetch(at('/api/chat'), {
      method: 'POST', signal: abort.signal, headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chatId, model, content, images, ...(maker && { shape: $('shape').value }), params: { ...params, tools: state.user.tools && params.tools, chrome: !!target } }),
    });
    if (!res.ok) throw new Error((await res.json().catch(() => null))?.error.message ?? 'Titanium did not answer. Check that it is still running.');
    started = true;
    if (!abort.signal.aborted) chatId = Number(res.headers.get('x-chat-id'));
    markChat().catch(() => {});
    for await (const line of lines(res.body)) {
      const part = JSON.parse(line);
      if (part.error) throw new Error(part.error);
      if (part.ask) { askTool(part.ask, reply.node); continue; }
      if (part.question) { askQuestion(part.question, reply.node); continue; }
      if (part.step !== undefined) {
        doing = !part.step ? 'Getting ready to draw…' : part.step < state[maker].steps ? `Drawing, step ${part.step} of ${state[maker].steps}…` : `Finishing the ${MAKERS[maker].what}…`;
        frame ||= requestAnimationFrame(paint);
        continue;
      }
      if (part.picture) result = [part.picture];
      if (part.note) { reply.node.append(el('p', { className: 'quiet' }, part.note)); continue; }
      if (part.plan) { showPlan(part.plan, reply.node); continue; }
      if (part.chrome) {
        const { name, args } = part.chrome;
        doing = `${[DOING[name] ?? 'Working', args.url ?? seen.labels?.[args.number]].filter(Boolean).join(' ')}, in Chrome on ${chromePlace()?.name}`;
        frame ||= requestAnimationFrame(paint);
        await chromeStep(part.chrome, target, seen, abort.signal);
        doing = 'Thinking…';
        continue;
      }
      text += part.text ?? '';
      reasoning += part.reasoning ?? '';
      frame ||= requestAnimationFrame(paint);
    }
  } catch (e) {
    if (!started) { // nothing was saved: give the text back
      mine.node.remove();
      reply.node.remove();
      if (!$('messages').childElementCount) $('messages').append(hello());
      if (!$('prompt').value) $('prompt').value = content;
      if (!pictures.length) usePictures(images);
    }
    if (!abort.signal.aborted) throw e instanceof TypeError ? new Error('The connection was lost. Check that Titanium is still running.') : e;
  } finally {
    cancelAnimationFrame(frame);
    reply.node.querySelectorAll('.ask').forEach((card) => card.remove());
    if (started && !abort.signal.aborted) notifyDone(content.slice(0, 100));
    if (started) { paint(); if (!text) reply.body.replaceChildren(el('p', { className: 'quiet' }, 'Stopped before an answer.')); }
    if (result.length) goToEnd();
    if (answering === abort) setAnswering(null);
    refresh().catch(() => {});
  }
}

/* Speaking a message */

let recording = null;
let recordTimer;
function drawMic(label, { on = false, busy = false } = {}) {
  const mic = $('mic');
  mic.title = label;
  mic.setAttribute('aria-label', label);
  mic.setAttribute('aria-pressed', on);
  mic.querySelector('use').setAttribute('href', on ? '#i-stop' : '#i-mic');
  mic.classList.toggle('writing', busy);
  mic.disabled = busy;
}

async function dictate() {
  const started = visit;
  if (!recording) {
    if (state.speech.status !== 'ready') return enterSettings('audio');
    drawMic('Starting the microphone', { busy: true });
    try {
      recording = await record();
      if (started !== visit) { // the message field may be gone, so do not keep listening
        recording.stop().catch(() => {});
        recording = null;
      }
    } finally {
      drawMic(recording ? 'Stop and write' : 'Speak', { on: !!recording });
    }
    if (!recording) return;
    recordTimer = setTimeout(attempt(dictate), 295_000); // the server takes 5 minutes
    return;
  }
  const { stop } = recording;
  recording = null;
  clearTimeout(recordTimer);
  drawMic('Writing what you said', { busy: true });
  try {
    const sound = await stop();
    if (started !== visit) return;
    const { text } = await api(`POST /api/hear?language=${speechLanguage(toolbox)}`, sound);
    if (!text) throw new Error('Nothing was heard. Check the microphone and speak a little louder.');
    const prompt = $('prompt');
    prompt.value = prompt.value.trim() ? `${prompt.value.trimEnd()} ${text}` : text;
    prompt.focus();
  } finally {
    drawMic('Speak');
  }
}

/* Settings */

function useParams(values) {
  params = { ...values };
  const mark = () => $('open-controls').classList.toggle('changed', Object.keys(params).some((k) => !['thinking', 'tools', 'chrome'].includes(k) && params[k] !== ''));
  $('controls').replaceChildren(el('h2', {}, 'This chat'), ...paramFields(params, mark));
  mark();
  $('tools').setAttribute('aria-pressed', !!params.tools);
  $('thinking').value = params.thinking ?? 'auto';
}

async function loadOllama() {
  const { count } = await api('POST /api/ollama');
  await refresh();
  toast(count ? `${count} ${count === 1 ? 'model' : 'models'} loaded from Ollama.` : 'Ollama has no chat models yet.');
}

const toolbox = {
  api, at, act, attempt, button, progress, refresh, size, toast, openChat, loadOllama, choices, hubAdmin, placeName,
  state: () => state,
  hub: () => hub,
  here: () => place === 'here',
  save: attempt((changes) => act('POST /api/settings', changes)()),
  reopen: (page) => drawSettingsPage(page, toolbox),
  tour: () => { showPage('chat'); requestAnimationFrame(() => tour()); },
  signOut: async () => { await api('POST /api/signout'); location.reload(); },
  chatsChanged: markChat,
  chatDeleted: (id) => { if (id === chatId) clearChat(); },
  chatsDeleted: async () => { clearChat(); await markChat(); },
  defaultsChanged: () => { if (!chatId) useParams(state.user.params); },
};

const openSettings = attempt(async (page) => {
  if (page === 'models') return openModels();
  drawSettingsMenu(toolbox, openSettings);
  await drawSettingsPage(page, toolbox);
  showPage('settings');
});
function enterSettings(page) {
  $('settings-search').value = '';
  openSettings(page).then(() => { if (matchMedia('(max-width: 760px)').matches && page === 'preferences') document.body.classList.add('menu-open'); });
}

/* Wiring */

$('new-chat').onclick = newChat;
$('open-models').onclick = () => change(openModels);
$('open-hardware').onclick = () => { showHardware(!$('hardware-panel').matches(':popover-open')); document.body.classList.remove('menu-open'); };
$('close-hardware').onclick = () => { showHardware(false); $('open-hardware').focus(); };
$('settings-back').onclick = () => { showPage('chat'); };
$('settings-search').oninput = () => drawSettingsMenu(toolbox, openSettings);
$('places').ontoggle = (e) => { if (e.newState === 'open') { drawPlaces(); checkChromes().catch(() => {}); } };
$('computer').onchange = () => {
  if ($('computer').value === 'link') { location.href = `${hub.link}/#choose`; return; } // the shared address is where one can choose between them
  if ($('computer').value) enter($('computer').value);
};
$('profile-menu').onclick = (e) => {
  const row = e.target.closest('button');
  $('profile-menu').hidePopover();
  if (row?.dataset.open) enterSettings(row.dataset.open);
};
$('sign-out').onclick = attempt(toolbox.signOut);
$('load-ollama').onclick = attempt(loadOllama);
$('thinking').replaceChildren(...thinkingOptions());
$('thinking').onchange = () => { params.thinking = $('thinking').value; };
$('composer').onsubmit = attempt(sendMessage);
$('mic').onclick = attempt(dictate);
$('add-picture').onclick = () => $('picture-files').click();
$('picture-files').onchange = attempt(async ({ target }) => {
  const files = [...target.files];
  target.value = ''; // so the same picture can be chosen again
  await addPictures(files);
});
const imagesIn = (data) => [...data.files].filter((f) => f.type.startsWith('image/'));
// attempt() also stops what the browser would do itself: paste a file name, or leave the page and open the file.
$('prompt').onpaste = (e) => {
  const files = imagesIn(e.clipboardData);
  if (files.length && !e.clipboardData.types.includes('text/plain')) attempt(() => addPictures(files))(e);
};
$('chat').ondragover = (e) => { if (e.dataTransfer.types.includes('Files')) e.preventDefault(); };
$('chat').ondrop = (e) => {
  const files = imagesIn(e.dataTransfer);
  if (e.dataTransfer.types.includes('Files')) attempt(() => addPictures(files))(e);
};
$('tools').onclick = () => {
  params.tools = !params.tools;
  $('tools').setAttribute('aria-pressed', params.tools);
  toast(params.tools ? 'The model can now use files, web pages, programs and your mouse. It asks only before it makes, moves or deletes files.' : 'Computer tools are off.');
};
$('prompt').onkeydown = (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    if (!answering) $('composer').requestSubmit();
  }
};
$('model').onchange = () => { localStorage.model = $('model').value; drawMode(); };
$('unload').onclick = attempt(async () => {
  await refresh();
  if (state.busy && !confirm('Someone is getting an answer from the model. Unload it anyway?')) return;
  await act('POST /api/unload', { anyway: true })();
});
$('search').onsubmit = (e) => { e.preventDefault(); search(e.target.q.value.trim()); };
document.querySelectorAll('.menu').forEach((b) => { b.onclick = (e) => { e.stopPropagation(); document.body.classList.toggle('menu-open'); }; });
document.addEventListener('click', (e) => { if (!$('side').contains(e.target)) document.body.classList.remove('menu-open'); });
document.addEventListener('keydown', (e) => {
  if (!hub || e.isComposing) return;
  if (e.key === 'Escape' && !e.shiftKey) {
    if (document.body.classList.contains('menu-open')) document.body.classList.remove('menu-open');
    else if (!document.querySelector(':popover-open:not(#toast):not(#hardware-panel)') && !(CSS.supports('selector(:open)') && document.querySelector('select:open'))) answering?.abort();
  } else if (e.key === 'Escape') { showPage('chat'); $('prompt').focus(); }
  else if (e.ctrlKey && e.shiftKey && e.code === 'KeyO') { e.preventDefault(); newChat(); }
  else if (e.ctrlKey && e.key === '.') { e.preventDefault(); enterSettings('preferences'); }
});

applyLook();
startGlass();
try {
  await showApp();
} catch {
  try { showAuth(await api('GET /api/setup')); } catch (e) { toast(e.message); clearTimeout(toastTimer); } // the only text on the page, so it stays
}
