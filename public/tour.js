import { el } from './markdown.js';

// A short tour of the real page: each stop lights up one thing. Things that are hidden, such as the sidebar on a phone, are left out.
const STOPS = [
  ['model', 'Choose a model', 'The model writes the answers. Bigger ones are cleverer and slower. Get more on the Models page.'],
  ['prompt', 'Write here', 'Press Enter to send. The microphone writes down what you say.'],
  ['thinking', 'More or less thinking', 'More thinking helps with hard questions, but the answer takes longer.'],
  ['open-places', 'Choose computers', 'Pick the computer the model runs on, and the one where it may use Chrome.'],
  ['tools', 'Let it use this computer', 'Turn this on and the model can use files, programs and the mouse. It asks before it makes, moves or deletes files.'],
  ['profile-button', 'Settings', 'Add a computer, use Titanium on your phone, or change the look.'],
];

// Resolves when the person is done or skips it. Closing it with Esc also counts as seen.
export function tour() {
  const stops = STOPS.map(([id, ...words]) => [document.getElementById(id), ...words]).filter(([target]) => target.checkVisibility({ visibilityProperty: true }));
  if (!stops.length) return Promise.resolve();
  const light = el('div', { className: 'tour-light' });
  const title = el('h2', { id: 'tour-title' });
  const words = el('p', { id: 'tour-words' });
  const count = el('span', { className: 'quiet' });
  const next = el('button', { type: 'button', className: 'primary' });
  const skip = el('button', { type: 'button', textContent: 'Skip' });
  const card = el('div', { className: 'tour-card' }, title, words, el('div', { className: 'actions' }, count, skip, next));
  const dialog = el('dialog', { className: 'tour' }, light, card);
  dialog.setAttribute('aria-labelledby', 'tour-title');
  dialog.setAttribute('aria-describedby', 'tour-words');
  let at = 0;
  const place = () => {
    const r = stops[at][0].getBoundingClientRect();
    const edge = 6;
    Object.assign(light.style, { left: `${r.left - edge}px`, top: `${r.top - edge}px`, width: `${r.width + edge * 2}px`, height: `${r.height + edge * 2}px` });
    const left = Math.min(Math.max(r.left + r.width / 2 - card.offsetWidth / 2, 14), innerWidth - card.offsetWidth - 14);
    const below = r.bottom + 20;
    const top = below + card.offsetHeight < innerHeight - 14 ? below : Math.max(14, r.top - card.offsetHeight - 20);
    Object.assign(card.style, { left: `${left}px`, top: `${top}px` });
  };
  const show = () => {
    [, title.textContent, words.textContent] = stops[at];
    count.textContent = `${at + 1} of ${stops.length}`;
    next.textContent = at === stops.length - 1 ? 'Done' : 'Next';
    skip.hidden = at === stops.length - 1;
    place();
  };
  return new Promise((done) => {
    next.onclick = () => { if (at + 1 < stops.length) { at++; show(); } else dialog.close(); };
    skip.onclick = () => dialog.close();
    addEventListener('resize', place);
    dialog.onclose = () => { removeEventListener('resize', place); dialog.remove(); done(); };
    document.body.append(dialog);
    dialog.showModal();
    show();
    next.focus();
  });
}
