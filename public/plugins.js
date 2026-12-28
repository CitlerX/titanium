import { el } from './markdown.js';
import { icon, note, redraw, toggle } from './settings.js';

// The page "Plugins": everything a model can do on this computer. The list itself is in lib/plugins.js.
const ICONS = { files: 'files', documents: 'document', commands: 'commands', screen: 'tools', chrome: 'browser', web: 'web', code: 'code', cards: 'show', memory: 'personalization',
  chats: 'archived', skills: 'skills', helpers: 'users', tasks: 'tasks', questions: 'question', made: 'general' };
const STATES = { off: 'Off', running: 'Running', starting: 'Starting', waiting: 'Starts when the model needs it', problem: 'Does not work' };
const PARTS = { ready: 'Installed', installing: 'Downloading', missing: 'Not installed' };
// What a computer answers that does not know this page: itself, and through a shared link.
const OLDER = /^(Not found\.|That is not possible through a shared link)/;

let latest = 0;
let timer;

const card = (glyph, name, control, ...lines) => el('li', { className: 'panel' }, el('div', { className: 'title-line' }, icon(glyph), el('h3', {}, name), control), ...lines);
const state = (text) => el('span', { className: 'tag' }, text);
const turn = (t, route, id, load) => t.attempt(async (on, box) => {
  await t.api(route, { id, on }).catch((e) => { box.checked = !on; throw e; });
  await load();
});

export async function drawPlugins(box, t) {
  box.replaceChildren(); // it can still show another computer
  const list = el('ul', { className: 'plugins' });
  const more = el('div', { className: 'plugins-more' });
  const may = t.state().user.tools;
  const load = async () => {
    const mine = ++latest;
    clearTimeout(timer);
    const [plugins, connectors, skills] = await Promise.all([t.api('GET /api/plugins'), ...(may ? [t.api('GET /api/connectors'), t.api('GET /api/skills')] : [])]);
    if (mine !== latest) return;
    drawList(list, t, plugins, may, load);
    drawMore(more, t, plugins, connectors, skills, load);
    const { makers = [], speech } = t.state();
    if (connectors?.some((c) => c.state === 'starting') || [...makers, speech].some((m) => m.status === 'installing')) timer = setTimeout(() => { if (box.checkVisibility()) load().catch(() => {}); }, 2000);
  };
  const mine = latest + 1;
  try {
    await load();
  } catch (e) {
    if (e.stale) throw e;
    if (mine === latest) box.replaceChildren(el('p', { className: 'problem', role: 'alert' }, OLDER.test(e.message) ? `Titanium on ${t.placeName()} is older and does not know this page. Update it there, then open this page again.` : e.message));
    return;
  }
  if (mine !== latest) return;
  box.replaceChildren(
    el('p', {}, 'Everything a model can do here besides writing. What is on may be used in a chat when Computer tools, the screen button beside the message field, is on. Chrome is chosen with the computer button there instead. Questions work in every chat with a model that can use tools.'),
    note(may ? 'A switch applies to the whole computer: to every person, chat, helper and scheduled task.'
      : t.state().user.role !== 'admin' ? 'Only the admin can use Computer tools and change this list, so you see it without switches.'
        : 'Computer tools and these switches work only on the computer itself or over your own Tailscale network, so you see the list without switches.'),
    list, more);
}

function drawList(box, t, plugins, may, load) {
  redraw(box, plugins, () => plugins.map((p) => {
    let control = state(p.on ? 'On' : 'Off');
    if (may) {
      control = toggle(p.on, turn(t, 'POST /api/plugins', p.id, load));
      control.setAttribute('aria-label', `Use ${p.name}`);
      control.dataset.key = p.id;
    }
    return card(ICONS[p.id] ?? 'plugins', p.name, control, el('p', {}, p.about), el('p', { className: 'quiet' }, p.asks), ...(p.needs ? [el('p', { className: 'problem' }, p.needs)] : []));
  }));
}

// The parts that have pages of their own: only their names, their state and the way there.
function drawMore(box, t, plugins, connectors, skills, load) {
  const { makers = [], speech } = t.state();
  const skillsOn = plugins.find((p) => p.id === 'skills')?.on;
  const go = (label, page, open = t.openSettings) => {
    const b = t.button(label, () => open(page));
    b.dataset.key = page;
    return b;
  };
  redraw(box, [connectors, skills, skillsOn, makers.map((m) => m.status), speech.status], () => [
    ...(connectors ? [
      el('h2', {}, 'Connectors'),
      note('More tools, from programs and services that speak MCP. A tool that says it only reads is used without asking, and Titanium cannot check that it is true. Every other one asks each time.'),
      ...(connectors.length ? [el('ul', { className: 'panel rows' }, ...connectors.map((c) => {
        const on = toggle(c.on, turn(t, 'POST /api/connectors/on', c.id, load));
        on.setAttribute('aria-label', `Use ${c.name}`);
        on.dataset.key = `connector ${c.id}`;
        return el('li', {}, el('div', { className: 'what' }, el('strong', {}, c.name), el('span', { className: 'quiet' }, `${STATES[c.state]}. ${c.tools.length} ${c.tools.length === 1 ? 'tool' : 'tools'}.`),
          ...(c.error ? [el('span', { className: 'problem' }, c.error)] : [])), on);
      }))] : []),
      el('div', { className: 'actions' }, go('Add a connector', 'connectors')),
      el('h2', {}, 'Skills'),
      note(`Your own instructions for certain jobs. ${skillsOn ? 'The model reads one when a job fits.' : 'The plugin Skills is off, so models do not see them.'}`),
      ...(skills.length ? [el('ul', { className: 'panel rows' }, ...skills.map((s) => el('li', {}, el('div', { className: 'what' }, el('strong', {}, s.name), el('span', { className: 'quiet' }, s.description)), state(skillsOn ? 'On' : 'Off'))))] : []),
      el('div', { className: 'actions' }, go('Add a skill', 'skills')),
    ] : []),
    el('h2', {}, 'Pictures, videos and voice'),
    el('ul', { className: 'panel rows' },
      ...makers.map((m) => el('li', {}, el('div', { className: 'what' }, el('strong', {}, m.name), el('span', { className: 'quiet' }, `Makes ${m.what}s`)), state(PARTS[m.status]))),
      el('li', {}, el('div', { className: 'what' }, el('strong', {}, 'Voice'), el('span', { className: 'quiet' }, 'Writes what you say into the message field')), state(PARTS[speech.status]))),
    el('div', { className: 'actions' }, ...(makers.length && t.here() ? [go('Pictures and videos', 'best', t.openPage)] : []), go('Voice', 'audio')),
  ]);
}
