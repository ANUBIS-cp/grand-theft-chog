// Christmas in the city (1 December to 2 January, see christmasCity in packages/game/src/season.ts): snow
// settles on every roof, tree, car and stall, strings of coloured bulbs run along the rooflines and through the
// trees, and the plaza's fountain freezes under a big Christmas tree.
//
// The snow and the bulbs come from the pictures themselves, worked out once per picture: wherever the top of
// the drawing is roughly level (a roof, a canopy, a car roof), snow sits on it, lumpy and outlined in the art's
// navy ink, and the bulbs hang just under it. Steep sides stay bare, like real snow.

type Src = HTMLImageElement | HTMLCanvasElement;

export interface Dressing {
  /** The snow, the same size as the picture (transparent everywhere else): draw it over the picture. */
  snow: HTMLCanvasElement;
  /** Where bulbs hang, in the picture's pixels. */
  bulbs: { x: number; y: number }[];
}

/** Bulb colours: warm red, gold, green, ice blue. */
export const BULBS = ['#ff4d4d', '#ffd23f', '#5fe07a', '#7cc8ff'] as const;
export const BULB_LIGHT: readonly (readonly [number, number, number])[] = [
  [150, 40, 40],
  [150, 120, 40],
  [50, 130, 60],
  [50, 100, 150],
];

const INK = [26, 24, 48] as const;
const cache = new WeakMap<Src, Dressing>();

const width = (s: Src) => (s instanceof HTMLImageElement ? s.naturalWidth : s.width);
const height = (s: Src) => (s instanceof HTMLImageElement ? s.naturalHeight : s.height);

/**
 * Snow on a picture's level tops, and bulbs along them. `thick` is the snow's depth as a share of the picture's
 * width; `spacing` the gap between bulbs (share of width), 0 for none.
 */
export function dress(src: Src, thick: number, spacing: number, roof = 0): Dressing | null {
  const have = cache.get(src);
  if (have) return have;
  const w = width(src);
  const h = height(src);
  if (!w || !h) return null;
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const g = c.getContext('2d', { willReadFrequently: true })!;
  g.drawImage(src, 0, 0);
  const pic = g.getImageData(0, 0, w, h).data;
  const solid = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) solid[i] = pic[i * 4 + 3]! > 110 ? 1 : 0;
  // See-through bits inside the drawing (window glass, gaps) aren't sky: only see-through space joined to the
  // picture's edge is. Everything else counts as part of the drawing.
  {
    const sky = new Uint8Array(w * h);
    const stack: number[] = [];
    const seed = (i: number) => {
      if (!solid[i] && !sky[i]) {
        sky[i] = 1;
        stack.push(i);
      }
    };
    for (let x = 0; x < w; x++) {
      seed(x);
      seed((h - 1) * w + x);
    }
    for (let y = 0; y < h; y++) {
      seed(y * w);
      seed(y * w + w - 1);
    }
    while (stack.length) {
      const i = stack.pop()!;
      const x = i % w;
      if (x > 0) seed(i - 1);
      if (x < w - 1) seed(i + 1);
      if (i >= w) seed(i - w);
      if (i < w * (h - 1)) seed(i + w);
    }
    for (let i = 0; i < w * h; i++) if (!sky[i]) solid[i] = 1;
  }
  // Every exposed top in each column: solid with open air above it for a little way (so the top of the
  // picture, and roofs or ledges that stand clear, but not the inside of the drawing).
  const minAir = Math.max(3, Math.round(h * 0.025));
  const tops: number[][] = [];
  for (let x = 0; x < w; x++) {
    const col: number[] = [];
    let air = minAir;
    for (let y = 0; y < h; y++) {
      if (solid[y * w + x]) {
        if (air >= minAir) col.push(y);
        air = 0;
      } else air++;
    }
    tops.push(col);
  }
  // How steep the edge is at (x, y): the nearest tops a few columns either side.
  // Measured over a good stretch, so a bumpy treetop counts as the dome it is.
  const span = Math.max(3, Math.round(w / 26));
  const near = (x: number, y: number) => {
    if (x < 0 || x >= w) return null;
    let best: number | null = null;
    for (const t of tops[x]!) if (best === null || Math.abs(t - y) < Math.abs(best - y)) best = t;
    return best !== null && Math.abs(best - y) < span * 3 ? best : null;
  };
  const out = g.createImageData(w, h);
  const o = out.data;
  const depth = Math.max(3, w * thick);
  const put = (x: number, y: number, r: number, gg: number, b: number) => {
    if (x < 0 || y < 0 || x >= w || y >= h) return;
    const i = (y * w + x) * 4;
    o[i] = r;
    o[i + 1] = gg;
    o[i + 2] = b;
    o[i + 3] = 255;
  };
  const edge: { x: number; y: number; d: number }[] = [];
  for (let x = 0; x < w; x++)
    for (const y of tops[x]!) {
      const l = near(x - span, y);
      const r = near(x + span, y);
      if (l === null || r === null) continue;
      const slope = Math.abs(r - l) / (2 * span);
      // Snow lies on anything gentler than about 60 degrees, deepest where it's level.
      const hold = Math.max(0, 1 - slope / 1.75);
      if (hold <= 0.08) continue;
      const lump = 0.8 + 0.2 * Math.sin(x * 0.11) + 0.12 * Math.sin(x * 0.037 + 1.7);
      edge.push({ x, y, d: Math.round(depth * lump * (0.35 + 0.65 * hold)) });
    }
  // Roofs (buildings): the upper part of the picture, seen from above, gets a patchy dusting of snow. Outlines
  // stay dark, and it thins out towards the walls.
  if (roof > 0) {
    const blob = (x: number, y: number) =>
      0.5 +
      0.28 * Math.sin(x * 0.045 + y * 0.02) * Math.sin(y * 0.06 - x * 0.013) +
      0.22 * Math.sin(x * 0.11 + y * 0.09);
    for (let x = 0; x < w; x++) {
      const first = tops[x]![0];
      if (first === undefined) continue;
      let last = first;
      for (let y = h - 1; y > first; y--)
        if (solid[y * w + x]) {
          last = y;
          break;
        }
      const reachDown = Math.round((last - first) * roof);
      for (let k = 0; k < reachDown; k++) {
        const y = first + k;
        const i = (y * w + x) * 4;
        if (pic[(y * w + x) * 4 + 3]! < 110) continue;
        const lum = pic[i]! * 0.3 + pic[i + 1]! * 0.55 + pic[i + 2]! * 0.15;
        if (lum < 55) continue;
        const a = Math.max(0, Math.min(1, (blob(x, y) - 0.42) * 3)) * (1 - k / reachDown) ** 0.6;
        if (a <= 0.02) continue;
        o[i] = 238;
        o[i + 1] = 242;
        o[i + 2] = 255;
        o[i + 3] = Math.round(225 * a);
      }
    }
  }
  // The snow itself: a rounded bank sitting on each edge, white shading to ice blue underneath.
  const snow = new Float32Array(w * h).fill(-1);
  for (const { x, y, d } of edge) {
    const lift = Math.max(1, Math.round(d * 0.3));
    for (let k = -lift; k <= d; k++) {
      const yy = y + k;
      if (yy < 0) continue;
      if (k > 0 && (yy >= h || !solid[yy * w + x])) break;
      snow[yy * w + x] = Math.max(0, k / d);
    }
  }
  // Outlined in the art's navy ink, as thick as the drawing's own lines, so it reads at game size.
  const ink = Math.max(1, Math.round(w / 170));
  const inked = new Uint8Array(w * h);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      if (snow[y * w + x]! < 0) continue;
      for (let dy = -ink; dy <= ink; dy++)
        for (let dx = -ink; dx <= ink; dx++) {
          if (dx * dx + dy * dy > ink * ink) continue;
          const xx = x + dx;
          const yy = y + dy;
          if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
          const n = yy * w + xx;
          if (snow[n]! >= 0) continue;
          // Round the outside of the snow, and along its lower edge where it meets the drawing.
          if (!solid[n] || dy > 0) inked[n] = 1;
        }
    }
  for (let i = 0; i < w * h; i++) {
    const x = i % w;
    const y = (i / w) | 0;
    if (snow[i]! >= 0) {
      const sh = snow[i]!;
      put(x, y, 246 - sh * 44, 249 - sh * 34, 255);
    } else if (inked[i]) put(x, y, INK[0], INK[1], INK[2]);
  }
  // Bulbs hang just under the snow along the level runs, evenly spaced.
  const bulbs: Dressing['bulbs'] = [];
  const gap = spacing * w;
  if (gap > 0)
    for (const e of edge)
      if (e.d > depth * 0.55 && bulbs.every((b) => Math.hypot(b.x - e.x, b.y - e.y) >= gap))
        bulbs.push({ x: e.x, y: e.y + e.d + Math.max(2, depth * 0.45) });
  // In order along each roofline, so the wire runs from one to the next.
  bulbs.sort((a, b) => a.x - b.x || a.y - b.y);
  g.clearRect(0, 0, w, h);
  g.putImageData(out, 0, 0);
  // Soften the snow's edge a touch.
  const soft = document.createElement('canvas');
  soft.width = w;
  soft.height = h;
  const sg = soft.getContext('2d')!;
  sg.filter = `blur(${Math.max(0.4, w / 1400)}px)`;
  sg.drawImage(c, 0, 0);
  const d: Dressing = { snow: soft, bulbs };
  cache.set(src, d);
  return d;
}

const treeCache = new WeakMap<Src, { x: number; y: number }[]>();

/** Bulbs scattered through a tree's leaves (picture pixels): inside the drawing, away from the trunk. */
export function treeBulbs(src: Src, n = 14): { x: number; y: number }[] {
  const have = treeCache.get(src);
  if (have) return have;
  const w = width(src);
  const h = height(src);
  if (!w || !h) return [];
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const g = c.getContext('2d', { willReadFrequently: true })!;
  g.drawImage(src, 0, 0);
  const a = g.getImageData(0, 0, w, h).data;
  const out: { x: number; y: number }[] = [];
  let seed = 7;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (let tries = 0; tries < 600 && out.length < n; tries++) {
    const x = Math.floor(w * (0.12 + rnd() * 0.76));
    const y = Math.floor(h * (0.08 + rnd() * 0.6));
    if (a[(y * w + x) * 4 + 3]! < 200) continue;
    if (out.some((p) => Math.hypot(p.x - x, p.y - y) < w * 0.12)) continue;
    out.push({ x, y });
  }
  treeCache.set(src, out);
  return out;
}

/** A bulb, lit or dimmed as it twinkles: a coloured dot with a bright core. */
export function drawBulb(
  g: CanvasRenderingContext2D,
  x: number,
  y: number,
  r: number,
  color: string,
  on: number,
) {
  g.globalAlpha = 0.35 + 0.65 * on;
  g.fillStyle = color;
  g.beginPath();
  g.arc(x, y, r, 0, Math.PI * 2);
  g.fill();
  if (on > 0.5) {
    g.globalAlpha = (on - 0.5) * 1.6;
    g.fillStyle = '#fffbe8';
    g.beginPath();
    g.arc(x - r * 0.25, y - r * 0.25, r * 0.45, 0, Math.PI * 2);
    g.fill();
  }
  g.globalAlpha = 1;
}

/** How lit bulb `i` is now (0-1): each its own slow twinkle, a few chasing along the string. */
export const twinkle = (i: number, now: number) => 0.5 + 0.5 * Math.sin(now / (520 + (i % 5) * 90) + i * 1.9);
