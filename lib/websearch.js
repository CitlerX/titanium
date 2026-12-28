import { getPage } from './chrome.js';

const MARK = 'class="result__a"';
const SIGNS = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
const code = (n) => (n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '');
const decode = (s) => s.replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|([a-z]{2,4}));/gi, (all, hex, number, name) => (hex ? code(parseInt(hex, 16)) : number ? code(Number(number)) : SIGNS[name.toLowerCase()] ?? all));
// Only for short pieces: on a long one a page could make this slow.
const words = (html) => decode(html.slice(0, 2000).replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim();

// The hits on DuckDuckGo's plain page. It goes forward only, so no page can keep it busy.
export function parseHits(page, most = 10) {
  const hits = [];
  for (let at = page.indexOf(MARK); at >= 0 && hits.length < most;) {
    const next = page.indexOf(MARK, at + MARK.length);
    const part = page.slice(at, next < 0 ? undefined : next);
    const before = page.slice(Math.max(0, at - 500), at);
    const tag = before.slice(before.lastIndexOf('<') + 1) + part.slice(0, part.indexOf('>') + 1);
    const link = URL.parse(decode(/\shref="([^"]{1,4000})"/.exec(tag.slice(0, 5000))?.[1] ?? ''), 'https://duckduckgo.com');
    const target = URL.parse(link?.searchParams.get('uddg') ?? link?.href); // the real address is inside their own
    const text = part.indexOf('class="result__snippet"');
    const inside = (from) => words(part.slice(part.indexOf('>', from) + 1).slice(0, 2000).split('</a>', 1)[0]);
    // What still points to DuckDuckGo is an advertisement.
    if (/^https?:$/.test(target?.protocol) && !/(^|\.)duckduckgo\.com$/.test(target.hostname)) hits.push({ title: inside(0), url: target.href, text: text < 0 ? '' : inside(text) });
    at = next;
  }
  return hits;
}

export async function webSearch(asked, signal, get = getPage) {
  const q = String(asked ?? '').trim().slice(0, 400);
  if (!q) throw new Error('Give the words to search for.');
  const { status, body } = await get(`https://html.duckduckgo.com/html/?${new URLSearchParams({ q })}`, AbortSignal.any([signal, AbortSignal.timeout(30_000)]));
  const hits = parseHits(body);
  if (hits.length) return `${hits.map((h, i) => `${i + 1}. ${h.title}\n${h.url}\n${h.text}`).join('\n\n')}\n\nUse read_page to read one of them.`;
  if (/anomaly-modal|challenge-form/.test(body)) throw new Error('The search engine wants proof that a person is searching, so there are no results. Do not try again now. Use chrome_search if you have it. If not, ask the user to choose a computer for Chrome with the button beside the message field.');
  if (status !== 200) throw new Error(`The search engine answered with error ${status}. Use chrome_search if you have it.`);
  return 'Nothing was found. Try other words.';
}
