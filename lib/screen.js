import { join } from 'node:path';
import { keyCodes } from './keys.js';

// Windows itself tells which buttons, fields and texts a window has and where, so the model picks a number instead of guessing a place in a picture.
const SCRIPT = join(import.meta.dirname, 'screen.ps1');
const RUN = '& ([scriptblock]::Create([IO.File]::ReadAllText($v.script)))';
const CHAT = '^Titanium( [-–—].*| .*Edge)?$'; // the window title of this chat in a browser
const LIMIT = 9000; // characters of text from a window

const KINDS = { Hyperlink: 'link', Edit: 'field', Document: 'text area', ComboBox: 'choice', CheckBox: 'checkbox', RadioButton: 'radio', TabItem: 'tab', MenuItem: 'menu item', ListItem: 'item', TreeItem: 'item', DataItem: 'item', SplitButton: 'button', Slider: 'slider', Button: 'button' };

const tidy = (s) => s.replace(/\s+/g, ' ').trim();

// Shops have one “Add to cart” for each thing they sell. Things with the same name also get the text just before them.
function tellApart(items) {
  const same = (i) => `${i.kind} ${tidy(i.name)}`;
  const count = Map.groupBy(items.filter((i) => i.kind !== 'Text' && i.enabled), same);
  let before = [];
  let label = '';
  for (const item of items) {
    const name = tidy(item.name);
    if (item.kind === 'Text') {
      if (name && !label.includes(name)) before.push(name);
      continue;
    }
    if (count.get(same(item))?.length > 1 && before.length) item.about = before.slice(-3).join(', ').slice(0, 100);
    label = name;
    before = [];
  }
}

// Turns what Windows says into text for the model, and keeps where each number is.
export function describeScreen(seen, note = '') {
  const windows = seen.windows.map((w, i) => `Window ${i + 1}: ${w.title} (${w.app})${w.id === seen.front ? ', in front' : w.small ? ', minimized' : ''}`);
  const head = `${note ? `${note.trim()}\n` : ''}Open windows:\n${windows.join('\n') || 'None'}\n`;
  if (seen.chat) return { text: `${head}\nThe window in front is this chat with the user. Nothing in it can be used. Use focus_window or open first.`, spots: [] };
  if (!seen.items) return { text: `${head}\nNo window is in front. Use focus_window or open first.`, spots: [] };
  tellApart(seen.items);
  const spots = [];
  let text = '';
  let label = '';
  let side = '';
  const views = ['', 'below', 'above'].flatMap((s) => seen.items.filter((i) => (i.side ?? '') === s));
  for (const item of views) {
    if (item.side && item.side !== side) {
      side = item.side;
      text += `\nFurther ${side === 'below' ? 'down' : 'up'}, out of view (a click scrolls there by itself):\n`;
    }
    const name = item.name.replace(/\s+/g, ' ').trim();
    if (item.kind === 'Text') {
      if (name && !label.includes(name)) text += `${name}\n`; // a button's own text comes after the button
      continue;
    }
    if (!item.enabled) continue;
    spots.push(item);
    label = name;
    const value = item.value.replace(/\s+/g, ' ').trim();
    text += `[${spots.length} ${KINDS[item.kind] ?? 'item'}: ${name.slice(0, 120) || `without a name, at x ${at(item.x, seen.box[0], seen.box[2])} y ${at(item.y, seen.box[1], seen.box[3])}`}${value && value !== name && item.kind !== 'Hyperlink' ? ` = "${value}"` : ''}${item.on ? ' (on)' : ''}${item.about ? `, for: ${item.about}` : ''}]\n`;
    if (text.length > LIMIT) { text += '(There is more. Scroll to see it.)\n'; break; }
  }
  const front = seen.windows.find((w) => w.id === seen.front);
  return { text: `${head}\nIn front: ${front?.title}\n${text || 'This window does not tell what is in it. Use the picture, and give x and y.'}`, spots };
}
const at = (n, from, to) => Math.round(((n - from) / (to - from)) * 1000);

export function makeScreen(powershell) {
  const seenBy = new WeakMap(); // what the model saw last, for each answer: two chats must not click by each other's numbers
  // `did` stays in the model's memory after the rest of the result is dropped, so it must say what was done to what.
  async function act(did, what, signal) {
    const last = seenBy.get(signal);
    const out = await powershell(RUN, { script: SCRIPT, chat: CHAT, window: last?.front ?? 0, ...what }, { signal });
    const cut = out.lastIndexOf('\n{');
    const seen = JSON.parse(out.slice(cut + 1));
    const { text, spots } = describeScreen(seen, cut > 0 ? out.slice(0, cut) : '');
    seenBy.set(signal, { front: seen.front, windows: seen.windows, box: seen.box, spots });
    const front = seen.windows.find((w) => w.id === seen.front)?.title ?? 'no window';
    return { text: `${did} In front now: ${front}\n${text}`, image: seen.image };
  }
  // Windows keeps a key or button down when the script that pressed it is stopped, so a second one lets go.
  async function holding(did, what, signal) {
    try { return await act(did, what, signal); } catch (e) {
      await powershell(RUN, { script: SCRIPT, do: 'release', codes: what.codes }).catch((e_) => console.error('A held key or button may still be down:', e_.message));
      throw e;
    }
  }
  function ready(signal) {
    const last = seenBy.get(signal);
    if (!last?.box) throw new Error('There is no window to work in. Use look_at_screen, then focus_window or open.');
    return last;
  }
  // Commands go through run_command, which asks first when they can change files.
  function noTerminal(signal) {
    const last = ready(signal);
    if (/^(WindowsTerminal|OpenConsole|conhost|cmd|powershell|pwsh|wt|bash|wsl|mintty)$/i.test(last.windows.find((w) => w.id === last.front)?.app ?? '')) throw new Error('Typing in a terminal is closed. Use run_command.');
  }
  function spot({ number, x, y }, signal) {
    const last = ready(signal);
    if (number !== undefined) {
      const found = last.spots[number - 1];
      if (!found) throw new Error('That number is not on the screen. Look at the screen again.');
      if (found.secret) throw new Error('Passwords must be typed by the person.');
      return { x: found.x, y: found.y, kind: found.kind, name: found.name };
    }
    if (![x, y].every((n) => n >= 0 && n <= 1000)) throw new Error('Give a number from the list, or x and y from 0 to 1000 in the picture.');
    const [left, top, right, bottom] = last.box;
    return { x: Math.round(left + ((right - left) * x) / 1000), y: Math.round(top + ((bottom - top) * y) / 1000) };
  }
  const between = (n, least, most, usual) => Math.min(Math.max(Number(n) || usual, least), most);
  const named = ({ number, x, y }, signal) => { const s = seenBy.get(signal)?.spots[number - 1]; return s ? `${KINDS[s.kind] ?? 'item'} “${s.name.slice(0, 80)}”${s.about ? ` for: ${s.about}` : ''}` : `the place x ${x} y ${y}`; };
  return {
    look: (a, signal) => act('Looked at the screen.', { do: 'look' }, signal),
    focus: (a, signal) => {
      const window = seenBy.get(signal)?.windows[a.number - 1];
      if (!window) throw new Error('There is no window with that number. Look at the screen again.');
      return act(`Chose the window ${window.title}.`, { do: 'focus', window: window.id }, signal);
    },
    open: (a, signal) => {
      const what = String(a.what ?? '').trim();
      if (!what) throw new Error('Say what to open.');
      const url = /^https?:\/\//i.test(what) ? URL.parse(what)?.href : null;
      return act(`Opened ${what}.`, { do: 'open', ...(url ? { url } : { name: what }) }, signal);
    },
    click: (a, signal) => {
      if (a.button === 'right') noTerminal(signal); // there it pastes the clipboard as a command
      return act(`Clicked ${named(a, signal)}.`, { do: 'click', ...spot(a, signal), right: a.button === 'right', times: a.triple === true ? 3 : a.double === true ? 2 : 1 }, signal);
    },
    hover: (a, signal) => act(`Moved the mouse to ${named(a, signal)}.`, { do: 'hover', ...spot(a, signal) }, signal),
    drag: (a, signal) => {
      const target = { number: a.to_number, x: a.to_x, y: a.to_y };
      for (const n of [a.number, a.to_number]) if (seenBy.get(signal)?.spots[n - 1]?.side) throw new Error('Both places must be in view. Scroll first.');
      return holding(`Dragged ${named(a, signal)} to ${named(target, signal)}.`, { do: 'drag', ...spot(a, signal), to: spot(target, signal), codes: [1] }, signal);
    },
    // In a file window, dragging moves files.
    movesFiles: (signal) => { const last = seenBy.get(signal); return /^explorer$/i.test(last?.windows.find((w) => w.id === last.front)?.app ?? ''); },
    hold: (a, signal) => {
      noTerminal(signal);
      const seconds = between(a.seconds, 0.1, 10, 1);
      return holding(`Held ${a.keys} for ${seconds} seconds.`, { do: 'hold', codes: keyCodes(a.keys), ms: seconds * 1000 }, signal);
    },
    zoom: (a, signal) => {
      const [left, top, right, bottom] = ready(signal).box;
      const size = between(a.size, 50, 1000, 250) / 1000;
      return act(`The picture shows only the part around ${named(a, signal)}. For x and y the whole window still counts.`, { do: 'zoom', ...spot(a, signal), width: Math.round((right - left) * size), height: Math.round((bottom - top) * size) }, signal);
    },
    wait: (a, signal) => { const seconds = between(a.seconds, 0.5, 30, 2); return act(`Waited ${seconds} seconds.`, { do: 'wait', ms: seconds * 1000 }, signal); },
    readClipboard: async (a, signal) => (await powershell('Get-Clipboard -Raw', {}, { signal })) || 'There is no text on the clipboard.',
    writeClipboard: async (a, signal) => {
      if (typeof a.text !== 'string' || !a.text) throw new Error('The text is missing.');
      if (JSON.stringify(a.text).length > 30_000) throw new Error('That is too long for the clipboard. Use at most 25,000 characters, or save it in a file.'); // Windows takes no longer value
      await powershell('Set-Clipboard -Value $v.text', { text: a.text }, { signal });
      return 'The text is on the clipboard.';
    },
    type: (a, keys, signal) => { noTerminal(signal); return act(`Typed “${String(a.text).slice(0, 80)}” in ${named(a, signal)}${a.enter ? ' and pressed Enter' : ''}.`, { do: 'type', ...spot(a, signal), keys, clear: a.clear === true }, signal); },
    keys: (keys, signal) => { noTerminal(signal); return act(`Pressed ${keys}.`, { do: 'keys', keys }, signal); },
    scroll: (a, signal) => {
      const steps = Math.round(Math.min(Math.max(Number(a.pages) || 1, 0.2), 10) * 6); // turns of the wheel
      return act(`Scrolled ${a.direction === 'up' ? 'up' : 'down'}.`, { do: 'scroll', ...spot({ x: a.x ?? 500, y: a.y ?? 500 }, signal), d: a.direction === 'up' ? -steps : steps }, signal);
    },
  };
}
