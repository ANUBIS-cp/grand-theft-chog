// Prepares the Christmas pictures: node tools/images/christmas-art.ts
// Takes the magenta background off the Gemini pictures in art-in/christmas/, trims them and writes
// apps/web/public/art/christmas/*.webp (the plaza's big tree standing in the frozen fountain, the wreath on every gang's door).
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import sharp from 'sharp';
import { keyMagenta } from './key.ts';

const ROOT = new URL('../../', import.meta.url).pathname;
const OUT = join(ROOT, 'apps/web/public/art/christmas');
mkdirSync(OUT, { recursive: true });

async function cut(file: string, name: string, size: { width?: number; height?: number }) {
  const { data, info } = await sharp(join(ROOT, 'art-in/christmas', file))
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  keyMagenta(data, info.width, info.height);
  const out = await sharp(data, { raw: { width: info.width, height: info.height, channels: 4 } })
    .trim({ threshold: 1 })
    .resize({ ...size, fit: 'inside' })
    .webp({ quality: 88, alphaQuality: 95 })
    .toFile(join(OUT, `${name}.webp`));
  console.log(name, out.width, 'x', out.height);
}

await cut('tree.jpeg', 'tree', { width: 400 });
await cut('wreath.jpeg', 'wreath', { width: 128 });
