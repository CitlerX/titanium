// Liquid glass: each .glass element gets a lens that bends what is behind its rim.
// Only Chromium can use an SVG filter as a backdrop; other browsers keep the blur from style.css.
const RIM = 30; // px of rim that refracts
const BEND = 90; // px of maximum displacement
const NS = 'http://www.w3.org/2000/svg';
let count = 0;

function lensMap(w, h, radius) {
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  const image = ctx.createImageData(w, h);
  const px = image.data;
  for (let y = 0, i = 0; y < h; y++) {
    for (let x = 0; x < w; x++, i += 4) {
      // Distance and direction to the edge of a rounded rectangle.
      const cx = x + 0.5 - w / 2;
      const cy = y + 0.5 - h / 2;
      const qx = Math.abs(cx) - w / 2 + radius;
      const qy = Math.abs(cy) - h / 2 + radius;
      const corner = Math.hypot(Math.max(qx, 0), Math.max(qy, 0));
      const depth = radius - corner - Math.min(Math.max(qx, qy), 0);
      let nx = 0;
      let ny = 0;
      if (depth < RIM) {
        const t = 1 - Math.max(depth, 0) / RIM;
        const bend = 1 - Math.sqrt(1 - t * t); // profile of a rounded glass edge
        if (corner > 0) { nx = Math.max(qx, 0) / corner; ny = Math.max(qy, 0) / corner; }
        else if (qx > qy) nx = 1;
        else ny = 1;
        nx *= -Math.sign(cx) * bend;
        ny *= -Math.sign(cy) * bend;
      }
      px[i] = 128 + nx * 127;
      px[i + 1] = 128 + ny * 127;
      px[i + 2] = 128;
      px[i + 3] = 255;
    }
  }
  ctx.putImageData(image, 0, 0);
  return canvas.toDataURL();
}

const make = (name, attrs) => {
  const el = document.createElementNS(NS, name);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  return el;
};

function fit(el) {
  const w = el.offsetWidth;
  const h = el.offsetHeight;
  if (!w || !h || el.lensSize === `${w}x${h}`) return;
  el.lensSize = `${w}x${h}`;
  const radius = Math.min(parseFloat(getComputedStyle(el).borderTopLeftRadius) || 0, w / 2, h / 2);
  const box = { x: 0, y: 0, width: w, height: h };
  const id = `lens-${++count}`; // a new id each time: Chromium caches backdrop filters by url
  const filter = make('filter', { id, ...box, filterUnits: 'userSpaceOnUse', primitiveUnits: 'userSpaceOnUse', 'color-interpolation-filters': 'sRGB' });
  filter.append(
    make('feGaussianBlur', { in: 'SourceGraphic', stdDeviation: el.dataset.blur ?? 5, result: 'soft' }),
    make('feImage', { ...box, href: lensMap(w, h, radius), preserveAspectRatio: 'none', result: 'map' }),
    make('feDisplacementMap', { in: 'soft', in2: 'map', scale: BEND * 2, xChannelSelector: 'R', yChannelSelector: 'G' }),
  );
  document.getElementById('lenses').append(filter);
  el.style.backdropFilter = `url(#${id}) saturate(1.5)`;
  el.lens?.remove();
  el.lens = filter;
}

export function startGlass() {
  if (!navigator.userAgentData || matchMedia('(prefers-reduced-transparency: reduce)').matches) return;
  const timers = new WeakMap();
  const watch = new ResizeObserver((entries) => {
    for (const { target } of entries) {
      clearTimeout(timers.get(target));
      timers.set(target, setTimeout(fit, target.lens ? 80 : 0, target));
    }
  });
  for (const el of document.querySelectorAll('.glass')) watch.observe(el);
}
