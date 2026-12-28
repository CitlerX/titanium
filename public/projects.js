import { el } from './markdown.js';
import { SYSTEM_LIMIT } from './params.js';
import { note } from './settings.js';

let latest = 0; // goes up with every drawing, so a late answer does not draw over a newer one

function row(t, title, about, open) {
  const button = t.button('', open, { className: 'row' });
  button.append(el('span', {}, title), ...(about ? [el('span', { className: 'quiet' }, ` ${about}`)] : []));
  return el('li', {}, button);
}

const counted = (n) => `${n} ${n === 1 ? 'chat' : 'chats'}`;
const nameField = (props) => el('input', { required: true, maxLength: 100, autocomplete: 'off', ...props });

// Projects: draws the whole page into `box`. `t` is the toolbox from app.js. Without an `id` it lists them all.
export async function drawProjects(box, t, id, returning = false) {
  const run = ++latest;
  box.replaceChildren(note('Opening…'));
  try {
    const [projects, project] = await Promise.all([t.loadProjects(), id && t.api(`GET /api/project?id=${id}`)]);
    if (run !== latest) return;
    box.replaceChildren(...(id ? one(project, box, t) : list(projects, box, t)));
    if (id || returning) box.querySelector('h2').focus();
  } catch (e) {
    if (e.stale) throw e;
    if (run !== latest) return;
    // A new Titanium lets projects be read over a shared link.
    box.replaceChildren(el('p', { className: 'problem', role: 'alert' }, /shared link/.test(e.message) ? `Titanium on ${t.placeName()} is too old for projects. Update it there.` : e.message),
      el('div', { className: 'actions' }, t.button(id ? 'All projects' : 'Try again', () => drawProjects(box, t, undefined, true))));
  }
}

function list(projects, box, t) {
  const add = el('button', { className: 'primary' }, 'Create project');
  const name = nameField({ placeholder: 'For example: Garden' });
  const form = el('form', {}, el('label', {}, 'Name', name), add);
  form.onsubmit = t.attempt(async () => {
    add.disabled = true;
    try {
      const { id } = await t.api('POST /api/projects', { name: name.value, instructions: '' });
      await drawProjects(box, t, id);
    } finally { add.disabled = false; }
  });
  return [
    el('section', { className: 'panel' }, el('h2', { tabIndex: -1 }, 'New project'), note('A project holds chats that belong together. The model follows its instructions in all of them.'),
      t.state().remote ? note('Make and change projects on the computer itself.') : form),
    ...(projects.length ? [el('ul', { className: 'panel rows' }, ...projects.map((p) => row(t, p.name, counted(p.chats), () => drawProjects(box, t, p.id))))] : [note('You have no projects yet.')]),
  ];
}

function one({ id, name, instructions, chats }, box, t) {
  const fixed = !!t.state().remote;
  const title = el('h2', { tabIndex: -1 }, name);
  const status = note('', { role: 'status' });
  const nameInput = nameField({ value: name, readOnly: fixed });
  const text = el('textarea', { rows: 6, maxLength: SYSTEM_LIMIT, value: instructions, readOnly: fixed, placeholder: fixed ? '' : 'For example: Answer briefly and in Danish. My garden is small and faces north.' });
  const stored = { name, instructions };
  const changes = () => Object.fromEntries(Object.entries({ name: nameInput.value, instructions: text.value }).filter(([what, now]) => now !== stored[what]));
  const unsaved = () => Object.keys(changes()).length > 0;
  // What could not be saved is still there after another page or a reload.
  const kept = `project ${t.placeName()} ${id}`;
  const keep = () => { if (unsaved()) sessionStorage.setItem(kept, JSON.stringify(changes())); else sessionStorage.removeItem(kept); };
  let saving; // leaving a field saves it, and the click that left it must wait for that
  const save = t.attempt(async () => {
    if (!unsaved()) return;
    if (!nameInput.value.trim()) throw new Error('Give the project a name. Your changes are saved when it has one.');
    const now = changes();
    await t.api('POST /api/projects', { id, ...now });
    Object.assign(stored, now);
    keep();
    title.textContent = stored.name;
    status.textContent = 'Saved.';
    await t.loadProjects();
  });
  for (const input of [nameInput, text]) {
    input.oninput = () => { status.textContent = ''; keep(); };
    input.onchange = () => { saving = save(); };
  }
  const before = JSON.parse(sessionStorage.getItem(kept) ?? 'null');
  if (before && !fixed) {
    nameInput.value = before.name ?? name;
    text.value = before.instructions ?? instructions;
    saving = save();
  }
  return [
    el('div', { className: 'actions' }, t.button('All projects', async () => {
      await saving;
      await drawProjects(box, t, undefined, true);
    }, { className: 'small' })),
    el('section', { className: 'panel' }, title,
      el('label', { className: 'prompt-field' }, 'Name', nameInput),
      el('label', { className: 'prompt-field' }, el('span', {}, 'Instructions', el('small', {}, `The model follows them in every chat of this project.${fixed ? ' Change them on the computer itself.' : ' Saved when you leave the field.'}`)), text),
      status,
      el('div', { className: 'actions' }, t.button('New chat in this project', async () => { await saving; if (!unsaved()) t.newChat(id); }, { className: 'primary' }),
        ...(fixed ? [] : [t.button('Delete project', async () => {
          await saving;
          if (!confirm(`Delete the project “${title.textContent}”? Its chats are kept and become ordinary chats. The name and the instructions are deleted, and this cannot be undone.`)) return;
          await t.api(`DELETE /api/projects?id=${id}`);
          sessionStorage.removeItem(kept);
          await drawProjects(box, t, undefined, true);
        }, { className: 'danger' })]))),
    ...(chats.length ? [el('ul', { className: 'panel rows', ariaLabel: 'Chats in this project' }, ...chats.map((c) => row(t, c.title, c.archived && 'Archived', () => t.openChat(c.id, c.title))))]
      : [note('No chats in this project yet. You can also move a chat here: open it and press Chat controls beside the message field.')]),
  ];
}
