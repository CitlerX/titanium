import { el } from './markdown.js';
import { LANGUAGES, NUMBERS, SYSTEM_LIMIT, THINKING } from './params.js';

const $ = (id) => document.getElementById(id);
export const icon = (name) => el('span', { className: 'glyph', innerHTML: `<svg><use href="#i-${name}"/></svg>` });

export const thinkingOptions = () => Object.entries(THINKING).map(([value, label]) => new Option(label, value));

// Builds the system prompt and number fields for `values` and calls `save` after each valid change.
export function paramFields(values, save, prompt = true) {
  const system = el('textarea', { rows: 3, maxLength: SYSTEM_LIMIT, value: values.system ?? '', placeholder: 'For example: Answer briefly and in Danish.' });
  system.onchange = () => { values.system = system.value; save(); };
  const numbers = Object.entries(NUMBERS).map(([name, { label, hint, ...range }]) => {
    const input = el('input', { type: 'number', ...range, value: values[name] ?? '', placeholder: 'Default' });
    input.onchange = () => {
      if (!input.reportValidity()) return;
      if (input.value === '') delete values[name];
      else values[name] = input.valueAsNumber;
      save();
    };
    return field(label, hint, input);
  });
  return [
    ...(prompt ? [el('label', { className: 'prompt-field' }, el('span', {}, 'System prompt', el('small', {}, 'Instructions the model follows in the whole chat.')), system)] : [note('Set the system prompt for new chats on the computer itself.')]),
    el('details', { open: Object.keys(NUMBERS).some((n) => values[n] !== undefined) }, el('summary', {}, 'Advanced'), ...numbers),
  ];
}

export const field = (label, hint, control) => el('label', { className: 'field' }, el('span', {}, label, ...(hint ? [el('small', {}, hint)] : [])), control);
// `options` are [value, label] pairs, because an object would move number-like keys first.
const pick = (options, value, onchange) => {
  const select = el('select', { className: 'pick' }, ...options.map(([v, label]) => new Option(label, v)));
  select.value = value;
  select.onchange = () => onchange(select.value);
  return select;
};
export const toggle = (on, onchange) => {
  const box = el('input', { type: 'checkbox', className: 'switch', checked: on });
  box.setAttribute('role', 'switch');
  box.onchange = () => onchange(box.checked, box);
  return box;
};
export const note = (text, props = {}) => el('p', { className: 'quiet', ...props }, text);
const card = (...children) => el('section', { className: 'panel' }, ...children);
const textField = (label, props) => el('label', {}, label, el('input', props));

// Fills `box` again only when `now` has changed, and keeps the keyboard focus on the control with the same key.
export function redraw(box, now, draw) {
  const text = JSON.stringify(now);
  if (box.dataset.drawn === text) return;
  box.dataset.drawn = text;
  const focused = box.contains(document.activeElement) && document.activeElement.dataset.key;
  box.replaceChildren(...draw());
  if (focused) box.querySelector(`[data-key="${CSS.escape(focused)}"]`)?.focus();
}

/* Look, sound and notifications are kept in this browser */

export function applyLook() {
  const root = document.documentElement.style;
  root.colorScheme = localStorage.theme || '';
  root.fontSize = localStorage.textSize ? `${localStorage.textSize}px` : '';
}

// The language to listen for, or else the one the server guesses from this computer's country.
export const speechLanguage = (t) => (Object.hasOwn(LANGUAGES, localStorage.speechLanguage) ? localStorage.speechLanguage : t.state().speech.language);

// Fills the speech to text card on the Audio page. Also called while it installs.
export function drawSpeech(t, box = $('speech')) {
  if (!box) return;
  const { speech } = t.state();
  const now = JSON.stringify(speech);
  if (box.dataset.drawn === now) return;
  box.dataset.drawn = now;
  const about = `Press the microphone beside the message field, speak, and press it again. Whisper writes what you said${t.here() ? ', and the sound never leaves your own computers' : ` on ${t.placeName()}. The sound passes through the computer behind this address`}.`;
  box.replaceChildren(el('h2', {}, 'Speech to text'), ...(speech.status === 'ready' ? [
    note(about),
    field('Language you speak', '', pick(Object.entries(LANGUAGES), speechLanguage(t), (v) => { localStorage.speechLanguage = v; })),
  ] : speech.status === 'installing' ? [el('p', {}, `Downloading ${t.size(speech.done)} of ${t.size(speech.total)}`), t.progress('Speech to text', speech.done, speech.total)] : [
    note(about),
    ...(speech.error ? [el('p', { className: 'problem' }, speech.error)] : []),
    ...(t.hubAdmin() ? [
      note(`The download is ${t.size(speech.total)} from GitHub and Hugging Face.`),
      el('div', { className: 'actions' }, t.button('Install speech to text', t.act('POST /api/speech'), { className: 'primary' })),
    ] : [el('p', {}, t.here() ? 'Ask the admin to install it.' : `Install it in Titanium on ${t.placeName()}.`)]),
  ]));
}

let speaking;
export function readAloud(text, button) {
  const stop = speaking === button;
  speechSynthesis.cancel();
  if (stop) return;
  const speech = new SpeechSynthesisUtterance(text);
  speech.voice = speechSynthesis.getVoices().find((v) => v.name === localStorage.voice) ?? null;
  speech.rate = Number(localStorage.voiceRate) || 1;
  speech.onend = speech.onerror = () => {
    button.textContent = 'Read aloud';
    if (speaking === button) speaking = null;
  };
  speaking = button;
  button.textContent = 'Stop reading';
  speechSynthesis.speak(speech);
}

// Says whether it was shown.
export function notifyDone(body, title = 'The answer is ready') {
  if (localStorage.notify !== '1' || !document.hidden || Notification.permission !== 'granted') return false;
  const notice = new Notification(title, { body, icon: '/icon.svg' });
  notice.onclick = () => { window.focus(); notice.close(); };
  return true;
}

/* Computers */

// Shown both in settings and to people who have no computer yet.
export function connectCard(t) {
  const line = el('div', { role: 'status' });
  return card(
    el('h2', {}, 'Connect a computer'),
    el('ol', {},
      el('li', {}, 'Start Titanium on the computer you want to add.'),
      el('li', {}, 'Is it new there? Choose “I already have an account on another computer”. Otherwise sign in there, open Settings, Computers, and find “Connect this computer to a shared link”.'),
      el('li', {}, 'Enter this address, and the same email and password as here.', el('code', { className: 'key' }, location.origin))),
    ...(location.protocol === 'https:' ? [] : [note('This address works only on this computer. To connect another one, open Titanium at its https address first.')]),
    note('If you would rather not type your password there, use a code. That works under Settings, Computers.'),
    line,
    el('div', { className: 'actions' }, t.button('Get a code', async (e) => {
      const { code, minutes } = await t.api('POST /api/computers/code');
      line.replaceChildren(el('code', { className: 'key code-word' }, code), note(`Works once, for ${minutes} minutes. A new code replaces it.`));
      e.target.textContent = 'Get a new code';
    })));
}

// Fills the list on the Computers page. Also called on every poll.
export function drawComputers(t, box = $('computer-list')) {
  if (!box) return;
  const all = t.choices();
  redraw(box, all, () => (all.length ? all.map((c) => {
    const status = c.id === 'here' ? 'Online, the computer behind this address' : c.online ? 'Online' : 'Offline';
    const row = el('li', {}, el('div', { className: 'what' }, el('strong', {}, c.name), el('span', { className: 'quiet' }, status)));
    if (c.id === 'here') return row;
    const remove = t.button('Remove', async () => {
      if (!confirm(`Remove ${c.name}? Its chats and models stay on it. To use it here again, connect it with a new code.`)) return;
      await t.act(`DELETE /api/computers?id=${encodeURIComponent(c.id)}`)();
    });
    remove.dataset.key = c.id;
    remove.setAttribute('aria-label', `Remove ${c.name}`);
    row.append(remove);
    return row;
  }) : [el('li', { className: 'quiet' }, 'No computers yet. Connect one below.')]));
}

// This computer's own connection to somebody's shared link.
let linkTimer;
async function drawLink(t, box) {
  clearTimeout(linkTimer);
  const link = await t.api('GET /api/hub');
  const again = () => drawLink(t, box);
  redraw(box, link, () => {
    const problem = link.error ? [el('p', { className: 'problem', role: 'alert' }, link.error)] : [];
    const title = el('h2', {}, 'Connect this computer to a shared link');
    if (link.state === 'on' || link.state === 'connecting') {
      return [title, el('p', { role: 'status' }, link.state === 'on' ? 'Connected to' : 'Connecting to', el('code', { className: 'key' }, link.address)), ...problem,
        el('div', { className: 'actions' }, t.button('Disconnect', async () => {
          if (!confirm('Disconnect this computer from the shared link? You need a new code to connect it again.')) return;
          await t.api('DELETE /api/hub');
          await again();
        }))];
    }
    const byCode = textField('Code', { name: 'code', required: true, disabled: true, maxLength: 20, autocomplete: 'off', autocapitalize: 'characters', spellcheck: false, placeholder: 'ABCD-EFGH' });
    byCode.hidden = true;
    const byAccount = [textField('Email there', { name: 'email', type: 'email', required: true, maxLength: 200, autocomplete: 'off', value: t.hub().user.email }), textField('Password there', { name: 'password', type: 'password', required: true, maxLength: 1000, autocomplete: 'off' })];
    const swap = t.button('Use a code instead', () => {
      byCode.hidden = !byCode.hidden;
      byCode.querySelector('input').disabled = byCode.hidden;
      for (const f of byAccount) { f.hidden = !byCode.hidden; f.querySelector('input').disabled = f.hidden; }
      swap.textContent = byCode.hidden ? 'Use a code instead' : 'Use email and password instead';
    });
    const form = el('form', {},
      textField('Address', { name: 'address', type: 'url', required: true, autocomplete: 'off', placeholder: 'https://', value: link.address ?? '' }),
      ...byAccount, byCode, el('div', { className: 'actions' }, el('button', {}, 'Connect'), swap));
    form.onsubmit = t.attempt(async () => {
      const send = form.querySelector('button:not([type])');
      send.disabled = true;
      try {
        await t.api('POST /api/hub', Object.fromEntries(new FormData(form)));
        await again();
      } finally {
        send.disabled = false;
      }
    });
    return [title, note('Then you can use your account on this computer from that address. Use the email and password you have there.'),
      el('p', {}, 'Connect only to a link whose owner you trust. That person’s computer passes on your chats. They could read or delete your chats here, and download or delete models. If you let models use Chrome here, they could use that window too.'), ...problem, form];
  });
  if (/^(on|connecting)$/.test(link.state)) linkTimer = setTimeout(() => { if (box.checkVisibility()) again().catch(() => {}); }, 3000);
}

/* Connectors */

const STATES = { off: 'Off', running: 'Running', starting: 'Starting', waiting: 'Starts when the model needs it', problem: 'Does not work' };
const RIGHTS = 'It runs on this computer with all your rights: it can read, change, delete and send every file you can. Titanium cannot limit it.';
let connectorTimer;
async function drawConnectors(t, box) {
  clearTimeout(connectorTimer);
  const list = await t.api('GET /api/connectors');
  const again = () => drawConnectors(t, box);
  redraw(box, list, () => (list.length ? list.map((c) => {
    const turn = async (on) => { try { await t.api('POST /api/connectors/on', { id: c.id, on }); } finally { delete box.dataset.drawn; await again(); } };
    const on = toggle(c.on, t.attempt((v) => turn(v)));
    on.setAttribute('aria-label', `Use ${c.name}`);
    on.dataset.key = `on ${c.id}`;
    const remove = t.button('Remove', async () => {
      if (!confirm(`Remove ${c.name}? Its settings and secrets are deleted here.`)) return;
      await t.api(`DELETE /api/connectors?id=${c.id}`);
      await again();
    });
    remove.setAttribute('aria-label', `Remove ${c.name}`);
    return el('li', {},
      el('div', { className: 'what' }, el('strong', {}, c.name), el('span', { className: 'quiet' }, `${c.program ? 'Program' : 'Address'} ${c.where}. ${STATES[c.state]}.`),
        ...(c.error ? [el('span', { className: 'problem' }, c.error)] : []),
        ...(c.tools.length ? [el('details', {}, el('summary', {}, `${c.tools.length} ${c.tools.length === 1 ? 'tool' : 'tools'}`),
          el('ul', {}, ...c.tools.map((tool) => el('li', {}, el('div', { className: 'what' }, el('code', {}, tool.name), el('span', { className: 'quiet' }, `${tool.free ? 'Used without asking' : 'Asks first'}. ${tool.description}`))))))] : [])),
      el('div', { className: 'actions' }, ...(c.state === 'problem' ? [t.button('Try again', () => turn(true))] : []), remove, on));
  }) : [el('li', { className: 'quiet' }, 'No connectors yet. Add one below.')]));
  if (list.some((c) => c.state === 'starting')) connectorTimer = setTimeout(() => { if (box.checkVisibility()) again().catch(() => {}); }, 1000);
}

// Gives false when the person thinks better of it.
async function addConnectors(t, box, mcpServers) {
  const programs = Object.entries(mcpServers ?? {}).filter(([, s]) => s?.command);
  if (programs.length && !confirm(`Start ${programs.map(([name, s]) => `${name} (${[s.command, ...[s.args ?? []].flat()].join(' ').slice(0, 300)})`).join(', ')}?\n\n${RIGHTS} Go on only if you trust who made it.`)) return false;
  await t.api('POST /api/connectors', { mcpServers });
  await drawConnectors(t, box);
  return true;
}

/* Pages. Each returns the elements to show. `t` is the toolbox from app.js. */

const HOURS = [[5, '5 minutes'], [10, '10 minutes'], [30, '30 minutes'], [60, '1 hour'], [0, 'Until I unload it']];
const CONTEXTS = [4096, 8192, 16384, 32768, 65536, 131072, 262144].map((n) => [n, n.toLocaleString('en')]);

function usageTable(rows, withUser) {
  if (!rows.length) return note('No answers yet.');
  const n = (v) => Number(v).toLocaleString('en');
  return el('div', { className: 'wide' }, el('table', {},
    el('thead', {}, el('tr', {}, ...[...(withUser ? ['Person'] : []), 'Model', 'Answers', 'Tokens written'].map((h) => el('th', {}, h)))),
    el('tbody', {}, ...rows.map((r) => el('tr', {}, ...[...(withUser ? [r.user] : []), r.model, n(r.answers), n(r.tokens)].map((c) => el('td', {}, c)))))));
}

const PAGES = {
  preferences: (t) => [card(
    field('Theme', '', pick([['', 'Same as computer'], ['light', 'Light'], ['dark', 'Dark']], localStorage.theme ?? '', (v) => { localStorage.theme = v; applyLook(); })),
    field('Text size', '', pick([[14, 'Small'], ['', 'Normal'], [18, 'Large'], [21, 'Extra large']], localStorage.textSize ?? '', (v) => { localStorage.textSize = v; applyLook(); })),
    note('These are kept in this browser, so your phone can look different.'),
    ...(t.state() ? [field('Tour', 'A short look at what is where.', t.button('Show the tour', t.tour))] : []),
  )],

  keyboard: () => [card(...[
    ['New chat in a new tab', 'Ctrl + Shift + O'], ['Search your chats', 'Ctrl + K'], ['Go to tab 1 to 9', 'Alt + 1 to 9'], ['Close the tab', 'Alt + W'], ['Open a chat in its own tab', 'Ctrl + click'], ['Go to the message field', 'Shift + Esc'], ['Load the chosen model before you write', '/preload'], ['Open settings', 'Ctrl + .'],
    ['Send the message', 'Enter'], ['New line in the message', 'Shift + Enter'], ['Stop the answer', 'Esc'],
  ].map(([what, keys]) => el('div', { className: 'field' }, el('span', {}, what), el('kbd', {}, keys))))],

  audio: (t) => {
    const speech = card();
    speech.id = 'speech';
    drawSpeech(t, speech);
    if (!window.speechSynthesis) return [speech, card(note('This browser cannot read aloud.'))];
    const voices = [['', 'Browser default'], ...speechSynthesis.getVoices().map((v) => [v.name, `${v.name} (${v.lang})`])];
    speechSynthesis.onvoiceschanged = () => t.reopen('audio');
    return [speech, card(
      el('h2', {}, 'Read aloud'),
      field('Voice', 'Used by Read aloud under each answer.', pick(voices, localStorage.voice ?? '', (v) => { localStorage.voice = v; })),
      field('Speed', '', pick([[0.75, 'Slow'], [1, 'Normal'], [1.25, 'Fast'], [1.5, 'Faster']], localStorage.voiceRate ?? 1, (v) => { localStorage.voiceRate = v; })),
    )];
  },

  profile: (t) => {
    const { user } = t.hub();
    const name = el('form', {}, textField('Name', { name: 'name', autocomplete: 'name', maxLength: 80, required: true, value: user.name }), el('button', {}, 'Save name'));
    name.onsubmit = t.attempt(async () => { await t.act('POST /api/profile', { name: name.elements.name.value })(); t.toast('Name saved.'); });
    const password = el('form', {},
      el('input', { name: 'username', autocomplete: 'username', value: user.email, hidden: true }),
      textField('Current password', { name: 'current', type: 'password', autocomplete: 'current-password', required: true }),
      textField('New password', { name: 'password', type: 'password', autocomplete: 'new-password', minLength: 8, maxLength: 1000, required: true }),
      el('label', { className: 'check' }, el('input', { type: 'checkbox', onchange: (e) => { for (const n of ['current', 'password']) password.elements[n].type = e.target.checked ? 'text' : 'password'; } }), ' Show passwords'),
      el('button', {}, 'Change password'));
    password.onsubmit = t.attempt(async () => {
      const { current, password: next } = password.elements;
      await t.api('POST /api/password', { current: current.value, password: next.value });
      current.value = next.value = '';
      t.toast('Password changed. Other browsers are signed out, and an API key must be made again.');
    });
    return [card(note(user.email), name, password, el('div', { className: 'actions' }, t.button('Sign out', t.signOut)))];
  },

  computers: async (t) => {
    const list = el('ul', { className: 'panel rows', id: 'computer-list' });
    drawComputers(t, list);
    if (!t.hubAdmin()) return [list, connectCard(t)];
    const link = card();
    await drawLink(t, link);
    const chrome = card(
      el('h2', {}, 'Chrome for models'),
      field('Let models use Chrome on this computer', 'For your own account, also when the model runs on another of your computers.', toggle(!!t.state()?.settings.chrome, (on) => t.save({ chrome: on ? 1 : 0 }))),
      note('It is a separate Chrome window without your sign-ins, bookmarks and history. The model opens, reads, clicks and types there without asking. Choose the computer with the button beside the message field.'));
    return [list, chrome, connectCard(t), link];
  },

  personalization: async (t) => {
    const known = t.here() ? await t.api('GET /api/memories') : [];
    const values = { ...t.state().user.params };
    const save = t.attempt(async () => { await t.act('POST /api/params', values)(); t.defaultsChanged(); });
    return [card(
      note('Every new chat starts with these. You can change them for one chat with the controls button beside the message field.'),
      field('Thinking', 'More thinking gives better answers to hard questions, but takes longer. Only affects models that can think.',
        pick(Object.entries(THINKING), values.thinking ?? 'auto', (v) => { values.thinking = v; save(); })),
      ...paramFields(values, save, t.here()),
    ), ...(known.length ? [el('h2', {}, 'What models remember about you'), el('ul', { className: 'panel rows' }, ...known.map((m) => {
      const remove = t.button('Forget', async () => { await t.api(`DELETE /api/memories?id=${m.id}`); t.reopen('personalization'); });
      remove.setAttribute('aria-label', `Forget: ${m.text}`);
      return el('li', {}, el('div', { className: 'what' }, m.text), remove);
    }))] : [])];
  },

  notifications: (t) => {
    if (!window.Notification) return [card(note('This browser cannot show notifications from Titanium.'))];
    return [card(field('Tell me when an answer is ready', 'Shows a notification if you are in another tab or window. The model can also send you a short notice this way.', toggle(localStorage.notify === '1', t.attempt(async (on, box) => {
      if (on && await Notification.requestPermission() !== 'granted') {
        box.checked = false;
        throw new Error('The browser blocks notifications for this page. Allow them in the address bar first.');
      }
      localStorage.notify = on ? '1' : '';
    }))))];
  },

  archived: async (t) => {
    const chats = await t.api('GET /api/chats?archived');
    if (!chats.length) return [card(note('No archived chats. Archive a chat from the list in the sidebar to put it away without deleting it.'))];
    return [el('ul', { className: 'panel rows' }, ...chats.map((c) => el('li', {}, el('div', { className: 'what' }, c.title), el('div', { className: 'actions' },
      t.button('Open', () => t.openChat(c.id)),
      t.button('Restore', async () => { await t.api(`POST /api/chat/archive?id=${c.id}`, { archived: false }); await t.chatsChanged(); await t.reopen('archived'); }),
      t.button('Delete', async () => {
        if (!confirm(`Delete the chat “${c.title}”? This cannot be undone.`)) return;
        await t.api(`DELETE /api/chat?id=${c.id}`);
        t.chatDeleted(c.id);
        await t.reopen('archived');
      })))))];
  },

  data: (t) => [card(
    field('Export my chats', 'A JSON file with every project, chat and message.', el('a', { href: t.at('/api/export'), download: '', className: 'button' }, 'Export')),
    field('Delete all my chats', 'Archived chats too. This cannot be undone.', t.button('Delete all', async () => {
      if (!confirm('Delete all your chats, archived ones too? This cannot be undone.')) return;
      await t.api('DELETE /api/chats');
      await t.chatsDeleted();
      t.toast('All your chats are deleted.');
    }, { className: 'danger' })),
  )],

  usage: async (t) => [card(usageTable(await t.api('GET /api/usage')), note('Counts the chats you still have. Everything runs on your own computer, so nothing costs money per token.'))],

  general: (t) => [card(
    field('Context length', 'How much of a chat a model can read, in tokens. More uses more graphics memory. The model reloads with the next message.',
      pick(CONTEXTS, t.state().settings.context, (v) => t.save({ context: Number(v) }))),
    field('Keep in memory', 'How long an unused model stays loaded.', pick(HOURS, t.state().settings.keepMinutes, (v) => t.save({ keepMinutes: Number(v) }))),
  )],

  authentication: (t) => [card(field('Let people create accounts', 'When this is off, only you can add people, under Users.',
    toggle(!!t.state().settings.signups, (on) => t.save({ signups: on ? 1 : 0 }))))],

  tasks: async (t) => {
    if (!t.state().user.tools) return [card(note('Scheduled tasks are only open on the computer itself or over your own Tailscale network.'))];
    const tasks = await t.api('GET /api/tasks');
    const about = card(note('Jobs a model does by itself, while Titanium is running. To make one, turn on computer tools in a chat and ask, for example: “Every weekday at 8, tell me which files in my Downloads folder are new.” Each run gets a chat of its own. Nobody is there to say yes, so a task cannot make, move or delete files, but it can change text inside them.'));
    const again = () => t.reopen('tasks');
    const time = (ms) => new Date(ms).toLocaleString([], { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
    if (tasks.some((k) => k.running || k.waiting)) setTimeout(() => { if (!$('settings').hidden && $('settings').dataset.page === 'tasks') again().catch(() => {}); }, 4000);
    if (!tasks.length) return [about];
    return [about, el('ul', { className: 'panel rows' }, ...tasks.map((k) => {
      const now = k.running ? 'Running now' : k.off ? 'Scheduled tasks are turned off under Plugins, so it does not run' : k.waiting ? 'Waiting until nobody uses a model' : k.paused ? 'Paused' : k.next === null ? 'Done' : `Next ${time(k.next)}`;
      const act = (label, action) => {
        const b = t.button(label, action);
        b.setAttribute('aria-label', `${label}: ${k.name}`);
        return b;
      };
      return el('li', {}, el('div', { className: 'what' }, el('strong', {}, k.name), el('span', { className: 'quiet' }, `${k.when}. ${now}.${k.last ? ` Last run ${time(k.last)}.` : ''} Model: ${k.model.replace(/^ollama\//, '')}`),
        el('details', {}, el('summary', {}, 'The job'), el('p', {}, k.job))),
      el('div', { className: 'actions' },
        ...(k.chat ? [act('Open last chat', async () => { await t.chatsChanged(); await t.openChat(k.chat); })] : []),
        ...(k.running || k.waiting ? [] : [act('Run now', async () => { await t.api(`POST /api/tasks/run?id=${k.id}`); await again(); })]),
        ...(k.next === null ? [] : [act(k.paused ? 'Go on' : 'Pause', async () => { await t.api(`POST /api/tasks/pause?id=${k.id}`, { paused: !k.paused }); await again(); })]),
        act('Delete', async () => {
          if (!confirm(`Delete the task “${k.name}”? Its chats stay.`)) return;
          await t.api(`DELETE /api/tasks?id=${k.id}`);
          await again();
        })));
    }))];
  },

  users: async (t) => {
    const users = await t.api('GET /api/users');
    const me = t.state().user.email;
    const again = () => t.reopen('users');
    const here = toggle(false, () => {});
    const add = el('form', {}, textField('Name', { name: 'name', maxLength: 80, required: true, autocomplete: 'off' }), textField('Email', { name: 'email', type: 'email', maxLength: 200, required: true, autocomplete: 'off' }),
      textField('Password', { name: 'password', type: 'password', minLength: 8, maxLength: 1000, required: true, autocomplete: 'new-password' }),
      field('May use this computer', 'When this is off, they can use only computers they connect themselves.', here), el('button', {}, 'Add person'));
    add.onsubmit = t.attempt(async () => { await t.api('POST /api/users', { ...Object.fromEntries(new FormData(add)), here: here.checked }); await again(); t.toast('Account created.'); });
    return [
      el('ul', { className: 'panel rows' }, ...users.map((u) => {
        const row = el('li', {}, el('div', { className: 'what' }, el('strong', {}, u.name), el('span', { className: 'quiet' }, `${u.email}, ${u.role === 'admin' ? 'admin' : 'member'}, ${u.chats} ${u.chats === 1 ? 'chat' : 'chats'}`)));
        if (u.email === me) return row;
        const reset = el('form', { hidden: true }, textField(`New password for ${u.name}`, { name: 'password', type: 'password', minLength: 8, maxLength: 1000, required: true, autocomplete: 'new-password' }), el('button', {}, 'Set password'));
        reset.onsubmit = t.attempt(async () => { await t.api('POST /api/users/password', { id: u.id, password: reset.elements.password.value }); await again(); t.toast(`Password changed for ${u.name}.`); });
        const may = toggle(u.role === 'admin' || !!u.here, t.attempt(async (on, box) => {
          await t.api('POST /api/users/here', { id: u.id, here: on }).catch((e) => { box.checked = !on; throw e; });
        }));
        may.disabled = u.role === 'admin'; // admins always may
        may.setAttribute('aria-label', `May use this computer: ${u.name}`);
        row.append(el('div', { className: 'actions' },
          t.button(u.role === 'admin' ? 'Make member' : 'Make admin', async () => {
            if (u.role !== 'admin' && !confirm(`Make ${u.name} an admin? Admins can change everything here, and remove other admins, you too.`)) return;
            await t.api('POST /api/users/role', { id: u.id, admin: u.role !== 'admin' });
            await again();
          }),
          t.button('New password', () => { reset.hidden = !reset.hidden; }),
          t.button('Delete', async () => {
            if (!confirm(`Delete the account of ${u.name} and all their chats? This cannot be undone.`)) return;
            await t.api(`DELETE /api/users?id=${u.id}`);
            await again();
          })), field('May use this computer', u.role === 'admin' ? 'Admins always may.' : '', may), reset);
        return row;
      })),
      card(el('h2', {}, 'Add a person'), add),
    ];
  },

  phone: async (t) => {
    const { state, host, open } = await t.api('GET /api/phone');
    const turn = (on, everyone = false) => async (e) => {
      if (everyone && !confirm('Open Titanium to the whole internet? Anyone can then reach the sign-in page, so every account needs a long password that is used nowhere else.')) return;
      e.target.disabled = true;
      const { link } = await t.api('POST /api/phone', { on, open: everyone }).finally(() => { e.target.disabled = false; });
      await t.reopen('phone');
      if (link) $('settings-body').append(card(el('p', {}, 'Tailscale needs your permission to give this computer an https address. Allow it on this page, then turn phone access on again.'), el('a', { href: link, target: '_blank', rel: 'noopener noreferrer', className: 'button primary' }, 'Allow in Tailscale')));
    };
    if (open) {
      return [card(el('h2', {}, 'Titanium is open to the internet'), el('p', {}, 'Open this address on any phone or computer and sign in. No app is needed.'), el('code', { className: 'key' }, `https://${host}`),
        note('Anyone can reach the sign-in page. Give every account a long password that is used nowhere else. New accounts cannot be created from the internet. This computer must be on and awake.'),
        el('div', { className: 'actions' }, t.button('Only my own devices', turn(true)), t.button('Turn off', turn(false))))];
    }
    const steps = el('ol', {}, el('li', {}, 'Install the Tailscale app on your phone and sign in with the same account as on this computer.'),
      el('li', {}, 'Open the address below in the phone’s browser and sign in to Titanium.'));
    if (state === 'on') {
      return [card(el('h2', {}, 'Phone access is on'), steps, el('code', { className: 'key' }, `https://${host}`),
        note('It works at home and away, as long as this computer is on and awake. Only devices in your Tailscale network can open it.'),
        el('div', { className: 'actions' }, t.button('Open to the internet', turn(true, true)), t.button('Turn off', turn(false))))];
    }
    const about = el('p', {}, 'Use Titanium from your phone, at home and away. Tailscale makes an encrypted connection between your own devices, and nothing is opened to the internet.');
    if (state === 'missing') return [card(about, el('p', {}, 'Tailscale is not installed on this computer.'), el('a', { href: 'https://tailscale.com/download', target: '_blank', rel: 'noopener noreferrer', className: 'button primary' }, 'Get Tailscale'))];
    if (state === 'stopped') return [card(about, el('p', {}, 'Tailscale is installed but not connected. Open it on this computer and connect.'), el('div', { className: 'actions' }, t.button('Check again', () => t.reopen('phone'))))];
    return [card(about, el('div', { className: 'actions' }, t.button('Turn on phone access', turn(true), { className: 'primary' })))];
  },

  analytics: async (t) => [card(usageTable(await t.api('GET /api/analytics'), true))],

  database: () => [card(field('Back up', 'One file with all accounts, chats and settings of everyone on this computer. Keep it private. Models are not included.',
    el('a', { href: '/api/backup', download: '', className: 'button' }, 'Download backup')))],

  connectors: async (t) => {
    const list = el('ul', { className: 'panel rows' });
    await drawConnectors(t, list);
    const area = (label, hint, props) => el('label', { className: 'prompt-field' }, el('span', {}, label, el('small', {}, hint)), el('textarea', { rows: 2, spellcheck: false, autocomplete: 'off', ...props }));
    const program = [el('p', {}, RIGHTS), textField('Program', { name: 'command', required: true, autocomplete: 'off', spellcheck: false, placeholder: 'npx' }),
      area('Arguments', 'One on each line.', { name: 'args', placeholder: '-y\nname-of-the-package' }),
      area('Environment', 'One on each line, such as API_KEY=secret.', { name: 'env' })];
    const address = [textField('Address', { name: 'url', type: 'url', required: true, autocomplete: 'off', placeholder: 'https://' }),
      textField('Secret header, if it needs one', { name: 'header', autocomplete: 'off', spellcheck: false, value: 'Authorization' }),
      textField('Its value', { name: 'secret', type: 'password', autocomplete: 'off', placeholder: 'Bearer ...' }),
      note('What the model gives a tool is sent to this address. Titanium cannot sign in on a web page for you (OAuth), so servers that need that do not work.')];
    const parts = { program: el('fieldset', {}, ...program), address: el('fieldset', { hidden: true, disabled: true }, ...address) };
    const kind = pick([['program', 'A program on this computer'], ['address', 'An address']], 'program', (v) => { for (const [k, part] of Object.entries(parts)) part.hidden = part.disabled = k !== v; });
    const rows = (text) => text.split('\n').map((r) => r.replace(/\r$/, '')).filter((r) => r.trim());
    const form = el('form', {}, textField('Name', { name: 'name', required: true, maxLength: 24, autocomplete: 'off', placeholder: 'notes' }), field('Kind', '', kind), ...Object.values(parts), el('button', {}, 'Add connector'));
    form.onsubmit = t.attempt(async () => {
      const f = Object.fromEntries(new FormData(form));
      const env = rows(f.env ?? '').map((r) => /^\s*([^=]+?)\s*=(.*)$/.exec(r));
      if (env.includes(null)) throw new Error('Write the environment as NAME=value, one on each line.');
      const server = f.url ? { url: f.url, headers: f.secret ? { [f.header.trim()]: f.secret } : {} }
        : { command: f.command, args: rows(f.args), env: Object.fromEntries(env.map(([, k, v]) => [k, v])) };
      if (await addConnectors(t, list, Object.fromEntries([[f.name, server]]))) { form.reset(); kind.value = 'program'; kind.onchange(); }
    });
    const paste = el('form', {}, area('Settings as JSON', 'The text with "mcpServers" that the maker of a connector gives. Programs in it run with all your rights.', { name: 'json', rows: 5, required: true, placeholder: '{"mcpServers": {"notes": {"command": "npx", "args": ["-y", "name-of-the-package"]}}}' }), el('button', {}, 'Add'));
    paste.onsubmit = t.attempt(async () => {
      let given;
      try { given = JSON.parse(paste.elements.json.value); } catch { throw new Error('This is not valid JSON. Copy all of it, with the first { and the last }.'); }
      if (await addConnectors(t, list, given?.mcpServers)) paste.reset();
    });
    return [card(note('Connectors give the model more tools, from programs and services that speak MCP (Model Context Protocol). They work when Computer tools is on in a chat. A tool that says it only reads is used without asking; Titanium cannot check that it is true. Every other tool asks you each time.')),
      list, card(el('h2', {}, 'Add a connector'), form), card(el('h2', {}, 'Paste settings'), paste)];
  },

  connections: (t) => {
    const { user, settings, models } = t.state();
    const cards = [];
    if (user.role === 'admin') {
      const url = el('input', { type: 'url', value: settings.ollamaUrl, required: true });
      url.onchange = () => { if (url.reportValidity()) t.save({ ollamaUrl: url.value }); };
      const count = models.filter((m) => m.ollama).length;
      cards.push(card(el('h2', {}, 'Ollama'),
        note(count ? `${count} ${count === 1 ? 'model' : 'models'} from Ollama. Load again after you add or remove models there.` : 'Use the models you already have in Ollama. Nothing is copied or downloaded.'),
        el('label', { className: 'prompt-field' }, 'Address', url),
        el('div', { className: 'actions' }, t.button('Load models from Ollama', async () => { await t.loadOllama(); await t.reopen('connections'); }, { className: 'primary' }))));
    }
    const line = el('p', { role: 'status' });
    cards.push(card(el('h2', {}, 'Use Titanium from other programs'),
      el('p', {}, 'Titanium speaks the OpenAI format. Set the base URL to ', el('code', {}, `${location.origin}/v1`), ' and create an API key.'), line,
      el('div', { className: 'actions' }, t.button(user.hasKey ? 'Replace API key' : 'Create API key', async (e) => {
        if (t.state().user.hasKey && !confirm('Replace the API key? Programs that use the old key stop working.')) return;
        const { key } = await t.api('POST /api/key');
        line.replaceChildren('Copy this key now. It is not shown again.', el('code', { className: 'key' }, key));
        e.target.textContent = 'Replace API key';
        await t.refresh();
      }))));
    return cards;
  },

  skills: async (t) => {
    const skills = await t.api('GET /api/skills');
    const form = (skill) => {
      const name = el('input', { name: 'name', required: true, maxLength: 60, pattern: '[a-z0-9]+(-[a-z0-9]+)*', title: 'Lower case letters, numbers and single hyphens, such as weekly-report', autocomplete: 'off', placeholder: 'weekly-report', value: skill?.name ?? '', readOnly: !!skill });
      const text = el('textarea', { name: 'text', required: true, rows: 6, maxLength: 18_000, value: skill?.text ?? '' });
      const box = el('form', {}, el('label', {}, 'Name', name),
        el('label', { className: 'prompt-field' }, 'What it is for, and when to use it', el('input', { name: 'description', required: true, maxLength: 300, autocomplete: 'off', placeholder: 'Writes my weekly report. Use it when I ask for a report.', value: skill?.description ?? '' })),
        el('label', { className: 'prompt-field' }, 'Instructions', text), el('div', { className: 'actions' }, el('button', {}, skill ? 'Save changes' : 'Add skill')));
      box.onsubmit = t.attempt(async () => {
        const values = Object.fromEntries(new FormData(box));
        if (!skill && skills.some((s) => s.name === values.name)) throw new Error('There is already a skill with that name. Change that one, or choose another name.');
        await t.api('POST /api/skills', values);
        await t.reopen('skills');
        t.toast('Skill saved.');
      });
      return box;
    };
    return [
      ...(skills.length ? [el('ul', { className: 'panel rows' }, ...skills.map((s) => {
        const change = form(s);
        change.hidden = true;
        const edit = t.button('Change', () => { change.hidden = !change.hidden; edit.setAttribute('aria-expanded', !change.hidden); });
        edit.setAttribute('aria-expanded', false);
        edit.setAttribute('aria-label', `Change ${s.name}`);
        const remove = t.button('Delete', async () => {
          if (!confirm(`Delete the skill ${s.name} and everything in its folder? This cannot be undone.`)) return;
          await t.api(`DELETE /api/skills?name=${encodeURIComponent(s.name)}`);
          await t.reopen('skills');
        });
        remove.setAttribute('aria-label', `Delete ${s.name}`);
        return el('li', {}, el('div', { className: 'what' }, el('strong', {}, s.name), el('span', { className: 'quiet' }, s.description)), el('div', { className: 'actions' }, edit, remove), change);
      }))] : []),
      card(el('h2', {}, 'Add a skill'), note('A skill is a set of instructions for one kind of job. With computer tools on, the model sees the names and reads the instructions when a job fits.'), form()),
    ];
  },
};

const MENU = {
  Personal: { preferences: 'Preferences', keyboard: 'Keyboard', audio: 'Audio', profile: 'Profile', computers: 'Computers', personalization: 'Personalization', notifications: 'Notifications' },
  Data: { archived: 'Archived chats', data: 'Data controls', usage: 'Usage' },
  System: { general: 'General', tasks: 'Scheduled tasks', authentication: 'Authentication', users: 'Users', phone: 'Phone access', analytics: 'Analytics', database: 'Database' },
  AI: { connections: 'Connections', connectors: 'Connectors', skills: 'Skills', models: 'Models' },
};
// These work without an open computer.
const ANYWHERE = ['preferences', 'keyboard', 'profile', 'computers', 'notifications'];
const WORDS = { computers: 'connect shared link code pc remove offline chrome browser', preferences: 'theme dark light text size tour help', audio: 'voice read aloud speech microphone whisper dictation language', profile: 'name password sign out', personalization: 'thinking system prompt temperature memory remember forget', data: 'export delete', general: 'context length memory', authentication: 'sign up accounts', phone: 'tailscale mobile remote internet public funnel', database: 'backup', tasks: 'schedule daily repeat time automatic', connections: 'ollama api key openai', connectors: 'mcp server tools program plugin', skills: 'instructions jobs tools' };

export function drawSettingsMenu(t, open) {
  const search = $('settings-search').value.trim().toLowerCase();
  $('settings-menu').replaceChildren(...Object.entries(MENU).flatMap(([group, pages]) => {
    if (group === 'System' && !(t.state() && t.hubAdmin())) return [];
    const usable = (id) => ANYWHERE.includes(id) || (t.state() && (id !== 'connections' || t.here()) && (id !== 'connectors' || (t.here() && t.state().user.tools)) && (id !== 'skills' || t.state().user.tools));
    const hits = Object.entries(pages).filter(([id, label]) => usable(id) && `${label} ${WORDS[id] ?? ''}`.toLowerCase().includes(search));
    return hits.length ? [el('h2', {}, group), ...hits.map(([id, label]) => {
      const row = el('button', { type: 'button', className: 'row' }, icon(id), label);
      row.dataset.page = id;
      row.toggleAttribute('aria-current', $('settings').dataset.page === id);
      row.onclick = () => open(id);
      return row;
    })] : [];
  }));
}

let latest;
export async function drawSettingsPage(id, t) {
  latest = id;
  const label = Object.values(MENU).map((pages) => pages[id]).find(Boolean);
  const content = await PAGES[id](t);
  if (latest !== id) return; // another page was opened while this one loaded
  $('settings').dataset.page = id;
  $('settings-title').textContent = label;
  $('settings-body').replaceChildren(...content);
  for (const row of $('settings-menu').querySelectorAll('.row')) row.toggleAttribute('aria-current', row.dataset.page === id);
}
