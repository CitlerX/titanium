// Windows' own numbers for keys, for holding one down and for keys in Chrome.
const CODES = { shift: 16, ctrl: 17, alt: 18, enter: 13, tab: 9, esc: 27, escape: 27, space: 32, backspace: 8, delete: 46, up: 38, down: 40, left: 37, right: 39, home: 36, end: 35, pageup: 33, pagedown: 34 };

// ctrl+shift+a gives [17, 16, 65]. The last one is the key itself.
export function keyCodes(keys) {
  const codes = String(keys).toLowerCase().split('+').map((k) => k.trim()).map((k) => (Object.hasOwn(CODES, k) ? CODES[k] : /^f([1-9]|1[0-2])$/.test(k) ? 111 + Number(k.slice(1)) : /^[a-z0-9]$/.test(k) ? k.toUpperCase().charCodeAt() : 0));
  if (codes.includes(0) || codes.slice(0, -1).some((c) => c < 16 || c > 18)) throw new Error('Write keys like enter, down or ctrl+a. The Windows key cannot be used.');
  return codes;
}
