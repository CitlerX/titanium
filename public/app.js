import { drawBest } from './best.js';
import { showCard, startCards } from './cards.js';
import { drawFind } from './find.js';
import { startGlass } from './glass.js';
import { drawLibrary } from './library.js';
import { lines } from './lines.js';
import { el, markdown } from './markdown.js';
import { record } from './mic.js';
import { drawPlugins } from './plugins.js';
import { drawProjects } from './projects.js';
import { applyLook, connectCard, drawComputers, drawSettingsMenu, drawSettingsPage, drawSpeech, field, notifyDone, paramFields, readAloud, redraw, speechLanguage, thinkingOptions } from './settings.js';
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
let tabs = []; // the open chats, in the order they are shown
let tab = blankTab(); // the one on the screen
let projects = []; // of the chosen computer: id, name and number of chats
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
  leaveTabs();
  projects = [];
  tab = blankTab(); // empty until the new computer has told which chats it has
  if (recording) {
    recording.stop().catch(() => {});
    recording = null;
    clearTimeout(recordTimer);
    drawMic('Speak');
  }
  place = id;
  if (id) localStorage.computer = id;
  state = undefined;
  if (!id) usePictures([]);
  searchRun++;
  document.body.dataset.heat = 'cold';
  for (const name of ['chats', 'scroll', 'tabs', 'model', 'local', 'results', 'engine', 'search-note']) $(name).replaceChildren();
  delete $('local').dataset.drawn;
  delete $('tabs').dataset.drawn;
  drawSend();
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
  for (const b of document.querySelectorAll('[data-tools]')) b.hidden = !state?.user.tools;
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
      chromes[c.id] = !allowed ? 'Turned off there. Turn it on at that computer, under Settings, Computers, and see that Chrome is on under Plugins.' : !found ? 'Chrome is not installed there.' : '';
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
  if (!signal.aborted) await api('POST /api/tool', { id, result: { text: result.text, image: result.image } }); // a picture only after chrome_look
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
    const busy = state && current()?.online && (state.engine.status === 'installing' || state.speech.status === 'installing' || state.testing || state.makers?.some((m) => m.status === 'installing') || state.loading || state.models.some((m) => /downloading|verifying/.test(m.status)));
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
  restoreTabs(chats);
  loadProjects().catch(() => {}); // a computer with an older Titanium has none
  if (!$('settings').hidden) return drawSettingsMenu(toolbox, openSettings);
  showPage('chat');
  $('prompt').focus();
  firstTour().then(() => { if (started === visit && !state?.models.some((m) => m.status === 'ready')) openModels(); });
}
const act = (route, body) => async () => { await api(route, typeof body === 'function' ? body() : body); await refresh(); };

function drawState() {
  if (!state) return;
  const admin = state.user.role === 'admin';
  const ready = state.models.filter((m) => m.status === 'ready');
  document.body.dataset.heat = tabs.some((t) => t.answering) || state.loading ? 'hot' : state.loaded ? 'warm' : 'cold';

  const select = $('model');
  const ids = [...ready.map((m) => m.id), ...readyMakers().map((m) => [m.id, state.best[m.what]?.id])].join();
  if (select.dataset.ids !== ids || !select.options.length) {
    const wanted = select.value || localStorage.model;
    select.dataset.ids = ids;
    select.replaceChildren(el('button', {}, el('selectedcontent')), ...(ready.length ? ready.map((m) => new Option(m.id.slice(m.id.indexOf('/') + 1) + (m.ollama ? ' (Ollama)' : ''), m.id)) : [new Option('No models yet', '')]), ...makerOptions());
    if ([...select.options].some((o) => o.value === wanted)) select.value = wanted;
  }
  drawMode();
  $('open-hardware').hidden = !hubAdmin();
  if (localStorage.hardware && hubAdmin() && !$('hardware-panel').matches(':popover-open') && matchMedia('(min-width: 761px)').matches) showHardware(true); // it was open last time
  $('unload').hidden = !admin || !(state.loaded || state.loading) || tabs.some((t) => t.answering);

  $('ollama').hidden = !hubAdmin() || state.models.some((m) => m.ollama);
  const gpu = state.gpus[0];
  $('hardware').textContent = `${place === 'here' ? 'This computer' : placeName()} has ${whole(state.memory)} of memory${gpu ? ` and ${gpu.name} with ${whole(gpu.memory)}` : ''}.`;

  drawSpeech(toolbox);
  $('open-best').hidden = place !== 'here' || !state.makers;
  $('makers').hidden = $('open-best').hidden || readyMakers().length > 0;
  drawBest(toolbox);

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
const readyMakers = () => state?.makers?.filter((m) => m.status === 'ready') ?? []; // a computer with an older Titanium does not say
const drawing = () => readyMakers().find((m) => m.id === $('model').value);
function drawMode() {
  const on = drawing();
  $('think').hidden = $('add-picture').hidden = !!on;
  $('shaping').hidden = !on;
  $('tools').hidden = !!on || !state?.user.tools;
  $('prompt').placeholder = on ? `Describe a ${on.what}` : 'Write a message';
}
// The recommended one of each kind comes first.
function makerOptions() {
  const makers = readyMakers();
  const best = (m) => state.best[m.what]?.id === m.id;
  return makers.toSorted((a, b) => a.what.localeCompare(b.what) || best(b) - best(a))
    .map((m) => new Option(`Make ${m.what}s (${m.name}${best(m) && makers.filter((o) => o.what === m.what).length > 1 ? ', recommended' : ''})`, m.id));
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

function useModel(id) {
  newChat();
  $('model').value = localStorage.model = id;
  drawMode();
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
    actions.push(keyed('toggle', button('Chat', () => useModel(m.id))));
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

function openBest() {
  showPage('best');
  drawBest(toolbox);
}

function openModels() {
  showPage('models');
  if (!$('results').childElementCount) search('');
}

// The pages of the side menu. Each draws itself into its own body every time it is opened.
const DRAW = { find: drawFind, projects: drawProjects, library: drawLibrary, plugins: drawPlugins, best: () => drawBest(toolbox) };
const openPage = attempt(async (name, ...what) => {
  showPage(name);
  $(name).querySelector('.scroll').scrollTop = 0;
  await DRAW[name]($(`${name}-body`), toolbox, ...what);
});

/* Chat */

function showPage(name) {
  if (!state && name !== 'settings') name = 'place'; // no computer is open
  for (const page of document.querySelectorAll('#app > main')) page.hidden = page.id !== name;
  $('open-models').toggleAttribute('aria-current', name === 'models');
  $('open-best').toggleAttribute('aria-current', name === 'best');
  $('open-more').toggleAttribute('aria-current', name === 'models' || name === 'best');
  for (const b of document.querySelectorAll('[data-page]')) b.toggleAttribute('aria-current', b.dataset.page === name);
  $('side-settings').hidden = name !== 'settings';
  $('side-main').hidden = name === 'settings';
  document.body.classList.remove('menu-open');
}

function drawChats(chats) {
  for (const t of tabs) {
    const chat = chats.find((c) => c.id === t.id);
    if (chat) Object.assign(t, { title: chat.title, project: chat.project ?? null });
  }
  $('chats').replaceChildren(...chats.map(({ id, title }) => {
    const open = button(title, (e) => openChat(id, title, e.ctrlKey || e.metaKey), { className: 'row', title });
    open.dataset.chat = id;
    const remove = button('', async () => {
      if (!confirm(`Delete the chat “${title}”? This cannot be undone.`)) return;
      closeChat(id);
      await api(`DELETE /api/chat?id=${id}`);
      drawChats(await api('GET /api/chats'));
    }, { className: 'icon', title: 'Delete', innerHTML: '<svg><use href="#i-delete"/></svg>' });
    remove.setAttribute('aria-label', `Delete ${title}`);
    const archive = button('', async () => {
      await api(`POST /api/chat/archive?id=${id}`, { archived: true });
      closeChat(id);
      await markChat();
    }, { className: 'icon', title: 'Archive', innerHTML: '<svg><use href="#i-archived"/></svg>' });
    archive.setAttribute('aria-label', `Archive ${title}`);
    return el('li', {}, open, el('div', { className: 'row-tools' }, archive, remove));
  }));
  drawTabs();
}
const markChat = () => api('GET /api/chats').then(drawChats);

/* The project of a chat: its name by the message field, and a list in Chat controls to move it */

const inProject = el('select', { className: 'pick' });
const projectField = field('Project', 'The model also follows the instructions of the project.', inProject);
function drawProject() {
  const name = projects.find((p) => p.id === tab.project)?.name;
  $('in-project').hidden = !name;
  $('in-project').querySelector('span').textContent = name ?? '';
  $('in-project').setAttribute('aria-label', `Project: ${name}`);
  projectField.hidden = !projects.length;
  redraw(inProject, projects.map((p) => [p.id, p.name]), () => [new Option('None', ''), ...projects.map((p) => new Option(p.name, p.id))]);
  inProject.value = tab.project ?? '';
  inProject.disabled = !!tab.answering && !tab.id; // the first message is on its way with the project it had
}
async function loadProjects() {
  projects = await api('GET /api/projects');
  for (const t of tabs) if (!projects.some((p) => p.id === t.project)) t.project = null; // deleted
  drawProject();
  return projects;
}
inProject.onchange = attempt(async () => {
  const t = tab;
  const project = Number(inProject.value) || null;
  try {
    if (t.id) await api(`POST /api/chat/project?id=${t.id}`, { project });
    t.project = project;
  } finally { drawProject(); }
});

function hello() { return el('h1', { className: 'hello' }, 'What do you want to know?'); }

/* Tabs: several chats open at once. Each keeps its own messages, answer, settings and unsent text. */

function blankTab() {
  return { id: null, title: 'New chat', project: null, box: el('div', { className: 'column' }, hello()), params: {}, model: '', draft: '', pictures: [], scroll: 0, answering: null, loaded: true, unread: false, paint: null, videos: new Map() };
}
const newTab = () => ({ ...blankTab(), params: { ...state.user.params } });

// Stops what the tabs are doing and gives back the memory of their videos.
function dropTab(t) {
  t.answering?.abort();
  t.answering = null;
  for (const src of t.videos.values()) URL.revokeObjectURL(src);
  t.videos.clear();
  t.box.remove();
}
function leaveTabs() {
  window.speechSynthesis?.cancel();
  tabs.forEach(dropTab);
  tabs = [];
}

const atEnd = () => $('scroll').scrollHeight - $('scroll').scrollTop - $('scroll').clientHeight < 80;
function showTab(t) {
  if (t !== tab) {
    window.speechSynthesis?.cancel();
    Object.assign(tab, { draft: $('prompt').value, pictures, model: $('model').value, scroll: atEnd() ? Infinity : $('scroll').scrollTop });
    tab = t;
    $('prompt').value = t.draft;
    usePictures(t.pictures);
  }
  t.unread = false;
  // The others only hide, because a page in a card would start again if it left the document.
  if (!t.box.isConnected) $('scroll').append(t.box);
  for (const box of $('scroll').children) {
    box.hidden = box !== t.box;
    if (box.hidden) box.querySelectorAll('video, audio').forEach((m) => m.pause());
  }
  t.paint?.(); // an answer is only drawn while it can be seen
  $('scroll').scrollTop = Math.min(t.scroll, $('scroll').scrollHeight);
  if ([...$('model').options].some((o) => o.value === t.model)) $('model').value = t.model;
  drawMode();
  useParams(t.params);
  drawSend();
  drawTabs();
  if (!t.loaded) loadTab(t).catch((e) => { if (!e.stale) toast(e.message); });
}

async function loadTab(t) {
  if (t.loading) return;
  t.loading = true;
  t.box.replaceChildren(el('p', { className: 'quiet' }, 'Opening the chat…'));
  try {
    const chat = await api(`GET /api/chat?id=${t.id}`);
    if (!tabs.includes(t)) return;
    Object.assign(t, { loaded: true, project: chat.project ?? null, params: chat.params, model: chat.model, scroll: Infinity });
    t.box.replaceChildren();
    for (const m of chat.messages) {
      const message = addMessage(m.role, t);
      message.show(m.content, m.reasoning, m.images);
      m.cards?.forEach(message.card); // a computer with an older Titanium sends none
    }
    if (t !== tab) return;
    showTab(t);
    await goToEnd(t);
  } catch (e) {
    if (tabs.includes(t)) t.box.replaceChildren(el('p', { className: 'problem' }, e.message), button('Try again', () => loadTab(t)));
    throw e;
  } finally {
    t.loading = false;
  }
}

const unused = (t) => t.loaded && !t.id && !t.answering && !(t === tab ? $('prompt').value.trim() || pictures.length : t.draft.trim() || t.pictures.length);
function newChat(project = null) {
  if (!state) return showPage('place');
  const free = (o) => unused(o) && o.project === project;
  let t = free(tab) ? tab : tabs.find(free);
  if (!t) tabs.push(t = { ...newTab(), model: $('model').value, project });
  showTab(t);
  showPage('chat');
  $('prompt').focus();
}

// A chat takes the place of the one on the screen, unless that one is busy or has unsent text.
function openChat(id, title = 'Chat', apart = false) {
  let t = tabs.find((o) => o.id === id);
  if (!t) {
    t = { ...newTab(), id, title, loaded: false };
    const old = tab;
    const keep = old.answering || $('prompt').value.trim() || pictures.length || (apart && !unused(old));
    tabs.splice(tabs.indexOf(old) + 1, 0, t);
    showTab(t);
    if (!keep) removeTab(old);
  } else showTab(t);
  showPage('chat');
}

function removeTab(t) {
  dropTab(t);
  const i = tabs.indexOf(t);
  if (i < 0) return;
  tabs.splice(i, 1);
  if (!tabs.length) tabs.push({ ...newTab(), model: $('model').value });
  if (t === tab) showTab(tabs[Math.min(i, tabs.length - 1)]);
  else drawTabs();
  drawState();
}
const closeChat = (id) => { const t = tabs.find((o) => o.id === id); if (t) removeTab(t); };
function closeTab(t) {
  const text = t === tab ? $('prompt').value : t.draft;
  if (t.answering && !confirm(`“${t.title}” is still being answered. Close the tab and stop the answer?`)) return;
  if (text.trim() && !confirm('The message you have not sent will be lost. Close the tab?')) return;
  const focused = $('tabs').contains(document.activeElement);
  removeTab(t);
  if (focused) $('tabs').querySelector('[aria-current]').focus();
}

// Kept in this browser for each computer, so the tabs are still there after a reload.
const savedTabs = () => { try { return JSON.parse(localStorage.tabs)[place] ?? {}; } catch { return {}; } };
function restoreTabs(chats) {
  const { ids = [], open } = savedTabs();
  const typed = { draft: $('prompt').value, pictures };
  tabs = ids.map((id) => chats.find((c) => c.id === id)).filter(Boolean).map(({ id, title }) => ({ ...newTab(), id, title, loaded: false }));
  const first = tabs.find((t) => t.id === open);
  if (!first) tabs.push(newTab());
  showTab(Object.assign(first ?? tabs.at(-1), typed));
}

function drawTabs() {
  if (!state || !tabs.length) return;
  $('chats').querySelectorAll('[data-chat]').forEach((b) => b.toggleAttribute('aria-current', Number(b.dataset.chat) === tab.id));
  let all = {};
  try { all = JSON.parse(localStorage.tabs); } catch { /* none yet */ }
  localStorage.tabs = JSON.stringify({ ...all, [place]: { ids: tabs.map((t) => t.id).filter(Boolean), open: tab.id } });
  const looks = tabs.map((t) => [t.title, t === tab, t.box.querySelector('.ask') ? 'needs you' : t.answering ? 'answering' : t.unread ? 'new answer' : '']);
  redraw($('tabs'), looks, () => tabs.map((t, i) => {
    const [title, now, doing] = looks[i];
    const open = button('', () => { showTab(t); showPage('chat'); }, { className: 'tab-open', title });
    open.append(...(doing ? [el('span', { className: `dot ${doing.split(' ')[0]}` })] : []), el('span', { className: 'tab-title' }, title));
    open.setAttribute('aria-label', doing ? `${title}, ${doing}` : title);
    open.toggleAttribute('aria-current', now);
    open.dataset.key = `open ${i}`;
    const close = button('×', () => closeTab(t), { className: 'tab-close', title: 'Close tab' });
    close.setAttribute('aria-label', `Close ${title}`);
    close.dataset.key = `close ${i}`;
    const item = el('li', {}, open, close);
    item.onmousedown = (e) => { if (e.button === 1) e.preventDefault(); }; // no scrolling with the wheel button
    item.onauxclick = (e) => { if (e.button === 1) closeTab(t); };
    return item;
  }));
  const shown = $('tabs').querySelector('[aria-current]')?.parentElement;
  if (shown && $('tabs').dataset.shown !== String(tabs.indexOf(tab))) shown.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  $('tabs').dataset.shown = tabs.indexOf(tab);
  drawProject();
}

// Pictures get their height when they are drawn, and the end of the chat moves down with it.
async function goToEnd(t) {
  const drawn = Promise.all([...t.box.querySelectorAll('img, video')].map((i) => (i.decode ? i.decode().catch(() => {}) : i.readyState || new Promise((done) => { i.onloadedmetadata = i.onerror = done; }))));
  await Promise.race([drawn, new Promise((done) => { setTimeout(done, 3000); })]); // some phones load a video only when it is played
  if (t === tab) $('scroll').scrollTop = $('scroll').scrollHeight;
}

let pictures = []; // JPEG as base64, sent with the next message
// Shows a picture or a video the model made. A WebM file starts with these letters in base64.
function made(data, videos) { // `videos`: the video as base64 -> its address, which holds memory until it is given back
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

function addMessage(role, t) {
  let source = '';
  t.box.querySelector('.hello')?.remove();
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
  const cards = el('div', { className: 'cards' });
  const node = el('article', { className: role }, thinking, body, cards, tools);
  node.setAttribute('aria-label', role === 'user' ? 'You' : 'Model');
  t.box.append(node);
  return {
    node,
    body,
    card: (card) => showCard(cards, card, toolbox),
    show(text, reasoning = '', images = []) {
      thinking.hidden = !reasoning.trim();
      if (reasoning) thoughts.replaceChildren(markdown(reasoning));
      if (role === 'user') body.replaceChildren(...images.map((i) => picture(i, 'Picture you sent')), text);
      else {
        source = text;
        tools.hidden = !text;
        body.replaceChildren(...images.map((i) => made(i, t.videos)), markdown(text));
      }
    },
  };
}

function drawSend() {
  $('send').setAttribute('aria-label', tab.answering ? 'Stop' : 'Send');
  $('send').querySelector('use').setAttribute('href', tab.answering ? '#i-stop' : '#i-send');
}
function setAnswering(t, abort) {
  t.answering = abort;
  drawSend();
  drawTabs();
  drawState();
}

const ASKS = { write_file: 'Write this file?', make_document: 'Make this file?', delete_file: 'Delete this? It goes to the recycle bin, or the Trash on a Mac.', move_file: 'Move this?', run_command: 'Run this command?', make_tool: 'Make this new tool?', start_command: 'Start this command?', save_skill: 'Save this skill?', schedule_task: 'Let the model do this by itself at the set time?' };
const DOING = { chrome_open: 'Opening', chrome_read: 'Reading', chrome_click: 'Clicking', chrome_type: 'Typing in', chrome_back: 'Going back',
  chrome_forward: 'Going forward', chrome_tabs: 'Changing tabs', chrome_scroll: 'Scrolling', chrome_hover: 'Pointing at', chrome_keys: 'Pressing keys', chrome_look: 'Looking', chrome_find: 'Finding words', chrome_wait: 'Waiting' };

// Shows what the model wants to do, word for word, and waits for the person.
function askTool({ id, name, args, code }, node) {
  const card = el('div', { className: 'panel ask' });
  const choose = (choice) => async () => { await api('POST /api/tool', { id, choice }); card.remove(); drawTabs(); };
  const show = Object.entries(args).map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v, null, 2)}`).join('\n');
  card.setAttribute('role', 'group');
  card.setAttribute('aria-label', 'The model asks for permission');
  card.append(el('strong', {}, ASKS[name] ?? `Use the tool ${name}?`), ...(show ? [el('pre', {}, show)] : []), ...(code ? [el('pre', {}, code)] : []),
    el('div', { className: 'actions' }, button('Allow', choose('yes'), { className: 'primary' }), button('Refuse', choose('no'))));
  node.append(card);
  card.scrollIntoView({ block: 'nearest' });
}

// One question with one answer is sent by the first click. Otherwise the person chooses for all of them first.
function askQuestions({ id, questions }, node) {
  const card = el('form', { className: 'panel ask' });
  const send = async (result) => { await api('POST /api/tool', { id, result }); card.remove(); drawTabs(); };
  const quick = questions.length === 1 && !questions[0].multiple;
  const fields = questions.map(({ question, options, multiple }) => {
    const own = el('input', { maxLength: 2000, placeholder: options.length ? 'Or write your own answer' : 'Your answer' });
    own.setAttribute('aria-label', `Your own answer: ${question}`);
    const clear = () => choices.forEach((c) => { c.ariaPressed = 'false'; });
    const choices = options.map(({ label, description }) => {
      const choice = el('button', { type: 'button', className: 'choice', ariaPressed: 'false' }, el('strong', {}, label), ...(description ? [el('span', { className: 'quiet' }, description)] : []));
      choice.onclick = attempt(async () => {
        if (quick) return send({ answers: [label] });
        const on = choice.ariaPressed !== 'true';
        if (!multiple) { clear(); own.value = ''; }
        choice.ariaPressed = String(on);
      });
      return choice;
    });
    if (!multiple) own.oninput = clear;
    return {
      box: el('fieldset', {}, el('legend', {}, question), ...(multiple ? [el('span', { className: 'quiet' }, 'Choose one or more')] : []), ...choices, own),
      answer: () => [...options.filter((_, i) => choices[i].ariaPressed === 'true').map((o) => o.label), own.value.trim()].filter(Boolean).join(', '),
    };
  });
  card.setAttribute('aria-label', 'The model asks a question');
  card.append(...fields.map((f) => f.box), el('div', { className: 'actions' }, el('button', { className: 'primary' }, 'Answer'), button('Skip', () => send({ skipped: true }))));
  card.onsubmit = attempt(() => {
    const answers = fields.map((f) => f.answer());
    if (!answers.some(Boolean)) throw new Error('Choose or write an answer, or press Skip.');
    return send({ answers });
  });
  node.append(card);
  card.scrollIntoView({ block: 'nearest' });
  notifyDone(questions[0].question.slice(0, 100), 'The model asks a question');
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
  const makers = readyMakers().map((m) => m.id);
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

// A browser opens at most six connections to one address, and the page needs some for itself.
const MOST_ANSWERS = 4;
let chromeUser = null; // the answer that uses Chrome now; there is one Chrome for all tabs

let sentAt = 0;
async function sendMessage() {
  const t = tab;
  if (t.answering) { if (Date.now() - sentAt > 500) t.answering.abort(); return; } // the second click of a double click is no Stop
  if (!t.loaded) throw new Error('This chat is not open yet.');
  const content = $('prompt').value.trim();
  const command = /^\/preload(?:\s+(.+))?$/i.exec(content);
  if (command) return preload(command[1] ?? '');
  const model = $('model').value;
  const images = pictures;
  const maker = drawing();
  if (!content && !images.length) return;
  if (!model) noModel();
  if (tabs.filter((o) => o.answering).length >= MOST_ANSWERS) throw new Error(`${MOST_ANSWERS} tabs are being answered. Wait until one is done, or stop one.`);

  sentAt = Date.now();
  const abort = new AbortController();
  const mine = addMessage('user', t);
  mine.show(content, '', images);
  const reply = addMessage('assistant', t);
  reply.body.replaceChildren(el('p', { className: 'quiet waiting' }, maker ? 'Getting ready to draw…' : state.drawing ? 'Waiting for a picture or a video to be finished…' : state.loaded === model ? 'Thinking…' : model.startsWith('ollama/') ? 'Waiting for Ollama…' : 'Loading the model into memory…'));
  $('prompt').value = '';
  usePictures([]);
  $('scroll').scrollTop = $('scroll').scrollHeight;
  if (!t.id) t.title = content.replace(/\s+/g, ' ').slice(0, 80) || 'Picture';
  setAnswering(t, abort);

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
    if (t !== tab && t.answering === abort) return; // showTab() draws it
    const follow = t === tab && atEnd();
    reply.show(text, reasoning, result);
    if (!text) reply.body.replaceChildren(el('p', { className: 'quiet waiting' }, doing));
    if (follow) $('scroll').scrollTop = $('scroll').scrollHeight;
  };
  t.paint = () => { if (started) paint(); };
  try {
    const res = await fetch(at('/api/chat'), {
      method: 'POST', signal: abort.signal, headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chatId: t.id, project: t.project, model, content, images, ...(maker && { shape: $('shape').value }), params: { ...t.params, tools: state?.user.tools && t.params.tools, chrome: !!target } }),
    });
    if (!res.ok) throw new Error((await res.json().catch(() => null))?.error.message ?? 'Titanium did not answer. Check that it is still running.');
    started = true;
    if (!abort.signal.aborted) t.id = Number(res.headers.get('x-chat-id'));
    markChat().catch(() => {});
    for await (const line of lines(res.body)) {
      const part = JSON.parse(line);
      if (part.error) throw new Error(part.error);
      if (part.ask) { askTool(part.ask, reply.node); drawTabs(); continue; }
      if (part.question) { askQuestions(part.question, reply.node); drawTabs(); continue; }
      if (part.step !== undefined) {
        doing = !part.step ? 'Getting ready to draw…' : part.step < maker.steps ? `Drawing, step ${part.step} of ${maker.steps}…` : `Finishing the ${maker.what}…`;
        frame ||= requestAnimationFrame(paint);
        continue;
      }
      if (part.picture) result = [part.picture];
      if (part.note) { reply.node.append(el('p', { className: 'quiet' }, part.note)); continue; }
      if (part.card) {
        const follow = t === tab && atEnd();
        reply.card(part.card);
        if (follow) $('scroll').scrollTop = $('scroll').scrollHeight;
        continue;
      }
      if (part.notify) { if (!notifyDone(part.notify, 'The model has a message')) toast(`The model says: ${part.notify}`); continue; }
      if (part.plan) { showPlan(part.plan, reply.node); continue; }
      if (part.chrome) {
        const { name, args } = part.chrome;
        while (chromeUser && chromeUser !== abort && !abort.signal.aborted) {
          doing = 'Waiting for another tab to be done with Chrome…';
          frame ||= requestAnimationFrame(paint);
          await new Promise((done) => { setTimeout(done, 300); });
        }
        if (abort.signal.aborted) break;
        chromeUser = abort;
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
      if (!t.box.childElementCount) t.box.append(hello());
      if (!t.id) t.title = 'New chat';
      if (t !== tab) {
        t.draft ||= content;
        if (!t.pictures.length) t.pictures = images;
      } else {
        if (!$('prompt').value) $('prompt').value = content;
        if (!pictures.length) usePictures(images);
      }
    }
    if (!abort.signal.aborted) throw e instanceof TypeError ? new Error('The connection was lost. Check that Titanium is still running.') : e;
  } finally {
    cancelAnimationFrame(frame);
    if (chromeUser === abort) chromeUser = null;
    t.paint = null;
    const ours = t.answering === abort; // not when the tab was closed
    if (ours) t.answering = null;
    if (ours && started && t !== tab) t.unread = true;
    reply.node.querySelectorAll('.ask').forEach((card) => card.remove());
    if (started && !abort.signal.aborted) notifyDone(content.slice(0, 100));
    if (started) { paint(); if (!text) reply.body.replaceChildren(el('p', { className: 'quiet' }, 'Stopped before an answer.')); }
    if (result.length) goToEnd(t);
    if (ours) setAnswering(t, null);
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
  const t = tab;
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
    const add = (old) => (old.trim() ? `${old.trimEnd()} ${text}` : text);
    if (t !== tab) { t.draft = add(t.draft); return; }
    $('prompt').value = add($('prompt').value);
    $('prompt').focus();
  } finally {
    drawMic('Speak');
  }
}

/* Settings */

function useParams(values) {
  const params = tab.params = { ...values };
  const mark = () => $('open-controls').classList.toggle('changed', Object.keys(params).some((k) => !['thinking', 'tools', 'chrome'].includes(k) && params[k] !== ''));
  $('controls').replaceChildren(el('h2', {}, 'This chat'), projectField, ...paramFields(params, mark));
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
  newChat, loadProjects,
  openPage: (name) => openPage(name),
  openBest: () => change(openBest),
  openSettings: (page) => openSettings(page),
  state: () => state,
  hub: () => hub,
  here: () => place === 'here',
  use: useModel,
  save: attempt((changes) => act('POST /api/settings', changes)()),
  reopen: (page) => drawSettingsPage(page, toolbox),
  tour: () => { showPage('chat'); requestAnimationFrame(() => tour()); },
  signOut: async () => { await api('POST /api/signout'); location.reload(); },
  chatsChanged: markChat,
  chatDeleted: closeChat,
  chatsDeleted: async () => { [...tabs].filter((t) => t.id || t.answering).forEach(removeTab); await markChat(); },
  defaultsChanged: () => {
    for (const t of tabs) if (!t.id && !t.answering) t.params = { ...state.user.params };
    if (!tab.id && !tab.answering) useParams(tab.params);
  },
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

$('new-chat').onclick = $('new-tab').onclick = () => newChat();
$('in-project').onclick = () => openPage('projects', tab.project);
$('controls').ontoggle = (e) => { if (e.newState === 'open') loadProjects().catch(() => {}); };
$('open-models').onclick = () => change(openModels);
$('open-best').onclick = $('see-best').onclick = () => change(openBest);
$('open-hardware').onclick = () => { showHardware(!$('hardware-panel').matches(':popover-open')); document.body.classList.remove('menu-open'); };
$('close-hardware').onclick = () => { showHardware(false); $('open-more').focus(); };
$('settings-back').onclick = () => { showPage('chat'); };
$('settings-search').oninput = () => drawSettingsMenu(toolbox, openSettings);
$('places').ontoggle = (e) => { if (e.newState === 'open') { drawPlaces(); checkChromes().catch(() => {}); } };
$('computer').onchange = () => {
  if ($('computer').value === 'link') { location.href = `${hub.link}/#choose`; return; } // the shared address is where one can choose between them
  if ($('computer').value) enter($('computer').value);
};
for (const menu of [$('more-menu'), $('profile-menu')]) menu.onclick = (e) => {
  const row = e.target.closest('button');
  menu.hidePopover();
  if (row?.dataset.open) enterSettings(row.dataset.open);
};
for (const b of document.querySelectorAll('[data-page]')) b.onclick = () => openPage(b.dataset.page);
$('sign-out').onclick = attempt(toolbox.signOut);
$('load-ollama').onclick = attempt(loadOllama);
$('thinking').replaceChildren(...thinkingOptions());
$('thinking').onchange = () => { tab.params.thinking = $('thinking').value; };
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
  tab.params.tools = !tab.params.tools;
  $('tools').setAttribute('aria-pressed', tab.params.tools);
  toast(tab.params.tools ? 'The model can now use what is on under Plugins, such as files, web pages, programs and your mouse. It asks only before it makes, moves or deletes files.' : 'Computer tools are off.');
};
$('prompt').onkeydown = (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    if (!tab.answering) $('composer').requestSubmit();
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
    else if (!$('chat').hidden && !document.querySelector(':popover-open:not(#toast):not(#hardware-panel)') && !(CSS.supports('selector(:open)') && document.querySelector('select:open'))) tab.answering?.abort();
  } else if (e.key === 'Escape') { showPage('chat'); $('prompt').focus(); }
  else if (e.ctrlKey && e.shiftKey && e.code === 'KeyO') { e.preventDefault(); newChat(); }
  else if (e.ctrlKey && !e.shiftKey && !e.altKey && e.code === 'KeyK' && state && !document.querySelector('dialog[open]')) { e.preventDefault(); openPage('find'); }
  else if (e.altKey && !e.ctrlKey && !e.shiftKey && !e.metaKey && state && !$('chat').hidden && !document.querySelector('dialog[open]')) {
    const t = tabs[/^Digit[1-9]$/.test(e.code) ? e.code.at(-1) - 1 : -1];
    if (t || e.code === 'KeyW') e.preventDefault();
    if (t) showTab(t);
    else if (e.code === 'KeyW') closeTab(tab);
  } else if (e.ctrlKey && e.key === '.') { e.preventDefault(); enterSettings('preferences'); }
});

applyLook();
startCards();
startGlass();
try {
  await showApp();
} catch {
  try { showAuth(await api('GET /api/setup')); } catch (e) { toast(e.message); clearTimeout(toastTimer); } // the only text on the page, so it stays
}
