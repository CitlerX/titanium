import { el } from './markdown.js';

// Cards in an answer: a page the model made, or a file from the computer.

// No address at all may be reached from a page. eval() is allowed, because calculators use it and it opens nothing more here.
export const PAGE_RULES = "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval'; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:; base-uri 'none'; form-action 'none'; webrtc 'block'";

const pages = new WeakMap(); // frame -> { html, number, started }
let numbers = 0;

// The frame asks for its page when it starts.
export function startCards() {
  addEventListener('message', (e) => {
    // A page that has gone can no longer be told by its window, so it gives its number.
    const frame = [...document.querySelectorAll('.card-page iframe')].find((f) => (e.source ? f.contentWindow === e.source : pages.get(f).number === e.data?.gone));
    if (!frame) return;
    const page = pages.get(frame);
    if (e.data === 'page escape' && frame.closest(':popover-open')) frame.closest('.card-page').hidePopover();
    if (e.data === 'page ready') {
      page.started = Date.now();
      frame.contentWindow.postMessage({ html: page.html, number: page.number }, '*'); // a shut in page has no address to name
    }
    // Games start again with location.reload(), but a browser may refuse that here and leave the card empty. The wait stops a page that does it all the time.
    if (e.data?.gone && Date.now() - page.started > 1000) frame.src = '/page.html';
  });
}

const save = (href, name) => el('a', { href, download: name }).click();
export async function saveFrom(src, name) {
  const res = await fetch(src, { headers: { range: 'bytes=0-0' } }); // or the message about a missing file would be saved in its place
  if (!res.ok) throw new Error((await res.json()).error.message);
  await res.body?.cancel();
  save(src, name);
}
export function savePage({ title, html }) {
  // Outside Titanium only these rules are left. They still stop it from loading things from other addresses.
  const href = URL.createObjectURL(new Blob([`<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${PAGE_RULES}">\n${html}`], { type: 'text/html' }));
  save(href, `${title}.html`);
  setTimeout(() => URL.revokeObjectURL(href), 60_000);
}

function pageCard({ title, html }, { button }) {
  const frame = el('iframe', { sandbox: 'allow-scripts', src: '/page.html', title, loading: 'lazy' });
  pages.set(frame, { html, number: ++numbers });
  const source = el('pre', { hidden: true, tabIndex: 0 }, html);
  const code = button('Code', () => {
    source.hidden = !source.hidden;
    frame.hidden = !source.hidden;
    code.setAttribute('aria-pressed', !source.hidden);
  }, { className: 'small' });
  code.setAttribute('aria-pressed', false);
  // A popover covers everything without moving the frame, which would start the page again.
  const full = button('Full size', () => {
    if (card.popover) return card.hidePopover();
    card.popover = 'auto';
    card.showPopover();
    full.textContent = 'Close';
  }, { className: 'small' });
  const keep = button('Save', () => savePage({ title, html }), { className: 'small' });
  const card = el('section', { className: 'panel card-view card-page' }, el('header', {}, el('strong', {}, title), full, code, keep), frame, source);
  card.ontoggle = (e) => {
    if (e.target !== card || e.newState !== 'closed') return;
    card.popover = null;
    full.textContent = 'Full size';
  };
  card.dataset.title = title;
  card.setAttribute('aria-label', `Page: ${title}`);
  return card;
}

function fileCard({ id, name, size, media, text, cut }, { button, at, size: inWords }) {
  const src = at(`/api/shown?id=${encodeURIComponent(id)}`);
  const view = media === 'image' ? el('img', { src, alt: name })
    : media === 'video' ? el('video', { src, controls: true, playsInline: true, preload: 'metadata', ariaLabel: name })
      : media === 'audio' ? el('audio', { src, controls: true, preload: 'metadata', ariaLabel: name })
        : text ? el('pre', { tabIndex: 0 }, text, ...(cut ? ['\n…'] : [])) : null;
  view?.addEventListener('error', () => view.replaceWith(el('p', { className: 'quiet' }, 'This file cannot be shown now. Ask the model to show it again, or save it.')));
  const keep = button('Save', () => saveFrom(src, name), { className: 'small' });
  keep.setAttribute('aria-label', `Save ${name}`);
  const card = el('section', { className: 'panel card-view' }, el('header', {}, el('strong', {}, name), el('span', { className: 'quiet' }, size < 1e6 ? `${Math.ceil(size / 1000)} KB` : inWords(size)), keep), ...(view ? [view] : []));
  card.setAttribute('aria-label', `File: ${name}`);
  return card;
}

// Opens a page in full size at once. It stops when it is closed.
export function showFull(box, card, toolbox) {
  const node = pageCard(card, toolbox);
  node.addEventListener('toggle', (e) => { if (e.target === node && e.newState === 'closed') node.remove(); });
  box.append(node);
  node.querySelector('button').click();
}

// They have their own box beside the text of the answer, because that text is drawn again with every word.
export function showCard(box, card, toolbox) {
  const node = card.kind === 'page' ? pageCard(card, toolbox) : fileCard(card, toolbox);
  const old = card.kind === 'page' && [...box.children].find((c) => c.dataset.title === card.title);
  if (old) old.replaceWith(node); else box.append(node);
}
