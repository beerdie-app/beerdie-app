// Draws the app icons in public/icons/ (SPEC.md §3.8): a cream die showing five on an
// amber field. Run by hand when the design changes (`node scripts/build-icons.mjs`), and
// commit its output; nothing runs it in a build. The output is the same on every run.
//
// The die stays inside the centre 80% circle, the safe zone of a maskable icon, so one
// image serves as the manifest's "any" and "maskable" icon and as the Apple touch icon.
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateSync } from "node:zlib";

const iconsDir = join(dirname(fileURLToPath(import.meta.url)), "..", "public", "icons");

const FIELD = [0xb4, 0x53, 0x09]; // #b45309, the manifest's theme_color
const DIE = [0xff, 0xfb, 0xeb]; // #fffbeb, the manifest's background_color
const PIP = [0x45, 0x1a, 0x03];

// In units of the icon's width, from its centre.
const DIE_HALF = 0.27;
const DIE_RADIUS = 0.06;
const PIP_RADIUS = 0.05;
const PIP_OFFSET = 0.13;
const PIPS = [
  [-PIP_OFFSET, -PIP_OFFSET],
  [PIP_OFFSET, -PIP_OFFSET],
  [0, 0],
  [-PIP_OFFSET, PIP_OFFSET],
  [PIP_OFFSET, PIP_OFFSET],
];
// Samples per pixel along each axis, for smooth edges.
const SAMPLES = 4;

function inDie(x, y) {
  const dx = Math.max(Math.abs(x) - (DIE_HALF - DIE_RADIUS), 0);
  const dy = Math.max(Math.abs(y) - (DIE_HALF - DIE_RADIUS), 0);
  return dx * dx + dy * dy <= DIE_RADIUS * DIE_RADIUS;
}

function inPip(x, y) {
  return PIPS.some(([px, py]) => (x - px) ** 2 + (y - py) ** 2 <= PIP_RADIUS ** 2);
}

// RGB rows, each led by PNG filter type 0 (none).
function draw(size) {
  const rows = Buffer.alloc(size * (1 + 3 * size));
  for (let row = 0; row < size; row++) {
    const start = row * (1 + 3 * size);
    for (let column = 0; column < size; column++) {
      const sum = [0, 0, 0];
      for (let i = 0; i < SAMPLES; i++) {
        for (let j = 0; j < SAMPLES; j++) {
          const x = (column + (j + 0.5) / SAMPLES) / size - 0.5;
          const y = (row + (i + 0.5) / SAMPLES) / size - 0.5;
          const color = inDie(x, y) ? (inPip(x, y) ? PIP : DIE) : FIELD;
          for (let c = 0; c < 3; c++) sum[c] += color[c];
        }
      }
      for (let c = 0; c < 3; c++) {
        rows[start + 1 + 3 * column + c] = Math.round(sum[c] / SAMPLES ** 2);
      }
    }
  }
  return rows;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const typed = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typed));
  return Buffer.concat([length, typed, crc]);
}

function png(size) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8; // bit depth
  header[9] = 2; // colour type: RGB, no alpha (a maskable icon must be opaque)
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(draw(size), { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

await mkdir(iconsDir, { recursive: true });
for (const [name, size] of [
  ["icon-192.png", 192],
  ["icon-512.png", 512],
  ["apple-touch-icon.png", 180],
]) {
  await writeFile(join(iconsDir, name), png(size));
  console.log(`build-icons: wrote public/icons/${name} (${size}x${size})`);
}
