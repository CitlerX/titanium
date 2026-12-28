import { el } from './markdown.js';

const date = (ms) => new Date(ms).toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' });

// The text with each of the words in a <mark>.
function marked(text, words) {
  if (!words.length) return [text];
  const longestFirst = [...words].sort((a, b) => b.length - a.length).map((w) => w.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&'));
  return text.split(new RegExp(`(${longestFirst.join('|')})`, 'iu')).map((part, i) => (i % 2 ? el('mark', {}, part) : part));
}

// Search: draws the whole page into `box`. `t` is the toolbox from app.js.
export async function drawFind(box, t) {
  const input = el('input', { type: 'search', maxLength: 200, placeholder: 'Search your chats', ariaLabel: 'Search your chats' });
  const line = el('p', { className: 'quiet' });
  line.setAttribute('role', 'status');
  const list = el('ul', { className: 'panel rows' });
  let timer;
  let last = 0; // goes up with every search, so an older one that answers late can be told apart

  const result = (c, words) => {
    const open = t.button('', (e) => t.openChat(c.id, c.title, e.ctrlKey || e.metaKey));
    open.append(
      el('span', {}, el('strong', {}, ...marked(c.title, words)), ...(c.archived ? [el('span', { className: 'tag' }, 'Archived')] : [])),
      el('span', { className: 'quiet' }, date(c.updated)),
      ...(c.text ? [el('small', { className: 'quiet' }, ...marked(c.text, words))] : []));
    return el('li', {}, open);
  };
  // Gives the chats it has drawn, or nothing if a newer search took over or it failed.
  const search = async () => {
    clearTimeout(timer);
    const mine = ++last;
    const words = input.value.split(/\s+/).filter(Boolean);
    try {
      const chats = await t.api(`GET /api/chats/search?q=${encodeURIComponent(words.join(' '))}`);
      if (mine !== last) return;
      line.className = 'quiet';
      line.textContent = !words.length ? (chats.length ? 'Your newest chats' : 'No chats yet.')
        : !chats.length ? 'No title or single message has all those words. Try fewer words.'
          : chats.length === 50 ? 'The first 50 chats. Write one more word to find fewer.' : `${chats.length} ${chats.length === 1 ? 'chat' : 'chats'}`;
      list.replaceChildren(...chats.map((c) => result(c, words)));
      return chats;
    } catch (e) {
      if (e.stale || mine !== last) return;
      list.replaceChildren();
      line.className = 'problem';
      // What an older Titanium answers through the link to a route it does not know.
      line.textContent = /through a shared link/.test(e.message) ? `Titanium on ${t.placeName()} is too old to search. Update it there.` : e.message;
    }
  };

  const form = el('form', { onsubmit: t.attempt(async () => {
    const [first] = await search() ?? [];
    if (first && document.activeElement === input) t.openChat(first.id, first.title); // not if the user went on to something else
  }) }, input);
  form.setAttribute('role', 'search');
  input.oninput = () => { last++; clearTimeout(timer); timer = setTimeout(search, 200); };
  box.replaceChildren(form, line, list);
  input.focus();
  await search();
}
