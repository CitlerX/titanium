import { saveFrom, savePage, showFull } from './cards.js';
import { el } from './markdown.js';
import { note } from './settings.js';

const KINDS = [['', 'All'], ['picture', 'Pictures'], ['video', 'Videos'], ['page', 'Pages']];
const NONE = { '': 'Nothing here yet.', picture: 'No pictures yet.', video: 'No videos yet.', page: 'No pages yet.' };
let kind = ''; // stays chosen when the page is opened again
let run = 0; // goes up with every new list, so a late answer is not drawn over it

// A browser opens at most six connections to one address, so a video is only fetched once it can be seen. It stops when it no longer is.
const watch = new IntersectionObserver((entries) => {
  for (const { target, isIntersecting } of entries) {
    if (!isIntersecting) target.pause();
    else if (!target.src) target.src = target.dataset.src;
  }
});

function item({ id, n, kind: what, title, time, chat, chatTitle, prompt }, box, big, t) {
  const words = (what === 'page' ? title : prompt?.trim()) || chatTitle;
  const url = `/api/library/item?id=${id}&n=${n}`;
  const src = t.at(`${url}&chat=${chat}`); // the number of a message can be used again after a delete, that of a chat cannot
  const act = (label, action) => {
    const b = t.button(label, action, { className: 'small' });
    b.setAttribute('aria-label', `${label}: ${words}`);
    return b;
  };
  const load = () => t.api(`GET ${url}`);
  let look;
  if (what === 'page') {
    look = t.button(title, async () => { const page = await load(); if (box.checkVisibility()) showFull(box, page, t); }, { className: 'look page' });
    look.setAttribute('aria-label', `Open the page ${title}`);
  } else {
    const view = what === 'video' ? el('video', { controls: true, loop: true, muted: true, playsInline: true, preload: 'metadata', ariaLabel: words })
      : el('img', { loading: 'lazy', alt: '', src });
    look = what === 'video' ? el('div', { className: 'look' }, view) : t.button('', () => {
      big.lastElementChild.replaceWith(el('img', { src, alt: words }));
      big.showModal();
    }, { className: 'look' });
    if (what === 'video') {
      view.dataset.src = src;
      watch.observe(view);
    } else {
      look.append(view);
      look.setAttribute('aria-label', `Open the picture: ${words}`);
    }
    view.onerror = () => look.replaceWith(note(`This ${what} did not arrive. Open the page again, or try Save.`));
  }
  return el('li', { className: 'panel' }, look,
    el('span', { className: 'words', title: prompt ?? '' }, prompt?.trim() || chatTitle),
    el('span', { className: 'quiet' }, new Date(time).toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' })),
    el('div', { className: 'actions' },
      act('Save', async () => { if (what === 'page') savePage(await load()); else await saveFrom(src, `titanium-${id}.${what === 'video' ? 'webm' : 'jpg'}`); }),
      act('Open chat', () => t.openChat(chat, chatTitle))));
}

// Your library: draws the whole page into `box`. `t` is the toolbox from app.js.
export async function drawLibrary(box, t) {
  const status = el('p', { className: 'quiet', role: 'status' });
  const list = el('ul', { className: 'made' });
  const nothing = el('div', { className: 'panel nothing', hidden: true });
  const big = el('dialog', { className: 'big', closedBy: 'any', tabIndex: -1, ariaLabel: 'Picture' }, t.button('Close', () => big.close(), { className: 'small' }), el('img'));
  big.onkeydown = (e) => e.stopPropagation(); // Escape would also stop an answer that is being written
  let next = '';

  const load = async (fresh) => {
    const mine = ++run;
    status.textContent = 'Loading…';
    let found;
    try {
      found = await t.api(`GET /api/library?kind=${kind}&before=${fresh ? '' : next}`);
    } catch (e) {
      if (mine !== run || e.stale) return;
      if (fresh) { list.replaceChildren(); nothing.hidden = true; }
      status.textContent = !t.here() && /shared link/.test(e.message) ? `Titanium on ${t.placeName()} is too old for this page. Update it there.` : e.message;
      more.textContent = 'Try again';
      more.hidden = false;
      return;
    }
    if (mine !== run) return;
    next = found.next;
    const items = found.items.map((i) => item(i, box, big, t));
    if (fresh) list.replaceChildren(...items); else list.append(...items);
    const count = list.childElementCount;
    status.textContent = found.filling ? 'Titanium is still looking through your older chats. Press Show more in a moment.'
      : count ? `${count}${next === null ? '' : ' newest'} shown` : '';
    nothing.hidden = count > 0 || found.filling;
    if (!nothing.hidden) {
      nothing.replaceChildren(el('strong', {}, NONE[kind]),
        ...(kind && kind !== 'page' ? [] : [el('p', {}, t.state()?.user.tools ? 'For a page, turn on Computer tools in a chat and ask the model to show you one, for example a chart, a drawing or a small game.'
          : 'Pages are made with Computer tools. Only the admin can use those, at the computer itself.')]),
        ...(kind === 'page' ? [] : [el('p', {}, `Open a new chat, choose ${kind === 'video' ? 'Make videos' : kind ? 'Make pictures' : 'Make pictures or Make videos'} in the list of models and describe what you want. ${t.hubAdmin() ? 'If they are not in the list, download a model for it first.' : 'If they are not in the list, the admin has to download a model for it first.'}`)]),
        ...(t.hubAdmin() && kind !== 'page' ? [t.button('Best for this computer', () => t.openBest())] : []));
    }
    more.textContent = 'Show more';
    const focused = document.activeElement === more;
    more.hidden = next === null;
    if (focused && more.hidden) (items[0] ?? list.lastElementChild)?.querySelector('button').focus();
  };

  const more = t.button('Show more', () => load(!list.childElementCount), { hidden: true });
  const filters = KINDS.map(([value, label]) => t.button(label, () => { kind = value; mark(); return load(true); }, { className: 'small' }));
  const mark = () => filters.forEach((f, i) => f.setAttribute('aria-pressed', KINDS[i][0] === kind));
  mark();
  const choose = el('div', { className: 'actions', role: 'group', ariaLabel: 'What to show' }, ...filters);
  box.replaceChildren(choose, status, nothing, list, more, big);
  await load(true);
}
