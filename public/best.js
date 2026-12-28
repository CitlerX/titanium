import { el } from './markdown.js';
import { field, note, redraw, toggle } from './settings.js';

// The page "Best for this computer": what each model managed here, and which one to use.
const $ = (id) => document.getElementById(id);
const KINDS = [['picture', 'Pictures'], ['video', 'Videos'], ['chat', 'Chat']];
const time = (s) => (s < 90 ? `${Math.max(1, Math.round(s))} seconds` : `${Math.round(s / 60)} minutes`);
const shown = {}; // kind -> { key, list }: the samples that are on the page, in the order they are shown
const videos = new Map(); // the video as base64 -> its address

const membersOf = (state, kind) => (kind === 'chat'
  ? state.models.filter((m) => m.status === 'ready').map((m) => ({ ...m, name: m.id.slice(m.id.indexOf('/') + 1) }))
  : state.makers.filter((m) => m.what === kind));

function resultOf(m, test, t) {
  if (test?.error) return el('span', { className: 'problem' }, test.error);
  const words = !test ? [m.status === 'ready' ? 'Not tried yet' : '']
    : test.speed ? [`${Math.round(test.speed * 10) / 10} tokens a second`, `${time(test.seconds)} until the first word, with loading`]
      : [time(test.seconds), test.memory && `${(test.memory / 2 ** 30).toFixed(1)} GB of graphics memory`];
  if (m.status !== 'ready') words.push(`${t.size(m.total)} to download`, `works best with ${m.needs} GB of graphics memory`);
  return el('span', { className: 'quiet' }, words.filter(Boolean).join(', '));
}

function row(m, t, { tests, testing, interrupted, best }) {
  const q = encodeURIComponent(m.id);
  const test = tests[m.id];
  const running = testing?.id === m.id;
  const name = m.name;
  const act = (label, action, props) => {
    const b = t.button(label, action, props);
    b.dataset.key = `${label === 'Try again' ? 'Try' : label} ${m.id}`;
    b.setAttribute('aria-label', `${label}: ${name}`);
    return b;
  };
  const remove = async () => {
    if (confirm(m.status === 'installing' ? `Stop the download of ${name}? What has arrived is thrown away.` : `Delete ${name} from this computer? You can download it again later.`)) await t.act(`DELETE /api/makers?id=${q}`)();
  };
  const actions = [];
  if (m.status === 'ready') actions.push(act('Use', () => t.use(m.id), best ? { className: 'primary' } : {}));
  if (t.hubAdmin()) {
    if (running) actions.push(act('Stop', t.act('DELETE /api/tests')));
    else if (m.status === 'ready') actions.push(act(test ? 'Try again' : 'Try', t.act(`POST /api/tests?id=${q}`), { disabled: !!testing }));
    if (m.status === 'missing') actions.push(act('Download', t.act(`POST /api/makers?id=${q}`), best ? { className: 'primary' } : {}));
    if (m.what && m.status === 'ready' && !running) actions.push(act('Delete', remove));
    if (m.status === 'installing') actions.push(act('Cancel', remove));
  }
  return el('li', {},
    el('div', { className: 'what' },
      el('strong', {}, name, ...(best ? [' ', el('span', { className: 'tag' }, 'Recommended')] : [])),
      ...(m.about ? [el('span', {}, `${m.about} `, el('a', { href: m.licence[1], target: '_blank', rel: 'noreferrer' }, `Licence: ${m.licence[0]}`))] : []),
      m.status === 'installing' ? el('span', { className: 'quiet' }, `${t.size(m.done)} of ${t.size(m.total)}`)
        : running ? el('span', { className: 'quiet waiting' }, testing.step && m.steps ? `Trying it now, step ${testing.step} of ${m.steps}` : 'Trying it now')
          : resultOf(m, test, t),
      ...(interrupted === m.id ? [el('span', { className: 'quiet' }, 'The last try stopped, because someone used a model. Try again when the computer is free.')] : []),
      ...(m.error && m.status === 'missing' ? [el('span', { className: 'problem' }, m.error)] : []),
      ...(m.status === 'installing' ? [t.progress(name, m.done, m.total)] : [])),
    el('div', { className: 'actions' }, ...actions));
}

function sampleView(data, alt) {
  if (!data.startsWith('GkXf')) return el('img', { src: `data:image/jpeg;base64,${data}`, alt }); // a WebM file starts with these letters
  if (!videos.has(data)) videos.set(data, URL.createObjectURL(new Blob([Uint8Array.from(atob(data), (c) => c.charCodeAt(0))], { type: 'video/webm' })));
  return el('video', { src: videos.get(data), controls: true, loop: true, muted: true, playsInline: true, ariaLabel: alt });
}

// The names stay hidden until one is chosen, so nobody chooses by name.
async function drawSamples(box, kind, t, state) {
  const with_ = membersOf(state, kind).filter((m) => m.status === 'ready' && state.tests[m.id]?.shown);
  const picked = with_.find((m) => state.tests[m.id].picked);
  const key = JSON.stringify(with_.map((m) => [m.id, state.tests[m.id].seconds]));
  if (shown[kind]?.key !== key) {
    shown[kind] = { key, list: [] };
    if (with_.length) shown[kind].list = (await t.api(`GET /api/tests?kind=${kind}`)).map((s) => [Math.random(), s]).sort((a, b) => a[0] - b[0]).map(([, s]) => s);
  }
  const { list } = shown[kind];
  redraw(box, [key, list.length, picked?.id, t.hubAdmin()], () => {
    if (list.length < 2) return [];
    return [
      el('h3', {}, picked ? `You liked ${picked.name} best` : 'Which one looks best to you?'),
      el('div', { className: 'samples' }, ...list.map(({ id, sample }, i) => {
        const { name } = with_.find((m) => m.id === id) ?? { name: id };
        const choose = t.button('This one', t.act('POST /api/tests/pick', { id }));
        choose.setAttribute('aria-label', `Choose ${kind} ${i + 1}`);
        return el('figure', {}, sampleView(sample, picked ? `Made by ${name}` : `${kind} ${i + 1}`),
          ...(picked ? [el('figcaption', {}, name)] : t.hubAdmin() ? [choose] : []));
      })),
      ...(picked && t.hubAdmin() ? [t.button('Choose again', t.act('POST /api/tests/pick', { kind }))] : []),
    ];
  });
}

// Called when the page opens and on every poll.
export function drawBest(t) {
  const state = t.state();
  if (!state?.makers || $('best').hidden) return;
  redraw($('best-auto'), [state.settings.autoTest, t.hubAdmin()], () => (t.hubAdmin()
    ? [field('Try new models by itself', 'Only when nobody has used this computer for a while. It stops as soon as someone does.', toggle(!!state.settings.autoTest, (on) => t.save({ autoTest: Number(on) })))] : []));
  for (const [kind, title] of KINDS) {
    const list = membersOf(state, kind);
    const best = state.best[kind];
    const name = (id) => list.find((m) => m.id === id)?.name;
    redraw($(`best-${kind}`), [list, list.map((m) => state.tests[m.id]), list.some((m) => m.id === state.testing?.id) ? state.testing : !!state.testing, state.interrupted, best, t.hubAdmin()], () => [
      el('h2', {}, title),
      ...(best ? [el('p', {}, el('strong', {}, name(best.id)), ` is recommended here. ${best.why}`)]
        : [note(kind === 'chat' ? (list.length ? 'Try your chat models to see which one suits this computer.' : 'Download a chat model on the Models page first.') : 'No model fits this computer.')]),
      ...(best?.maybe ? [note(`${name(best.maybe)} looks better in public rankings and should fit. It has not been tried here.`)] : []),
      ...(list.length ? [el('ul', { className: 'panel' }, ...list.map((m) => row(m, t, { tests: state.tests, testing: state.testing, interrupted: state.interrupted, best: best?.id === m.id })))] : []),
    ]);
    if (kind !== 'chat') drawSamples($(`samples-${kind}`), kind, t, state).catch((e) => { delete shown[kind]; if (!e.stale) console.error(e); });
  }
}
