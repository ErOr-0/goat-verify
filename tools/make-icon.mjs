// Draws the listing icon: a goat head with gold horns on a dark rounded square.
// usage: node tools/make-icon.mjs
import { writeFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';

const N = 1024;
const BG = [17, 20, 24];
const GOLD = [245, 179, 1];
const WHITE = [248, 246, 240];

const segment = (x, y, ax, ay, bx, by) => {
  const dx = bx - ax, dy = by - ay;
  const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy)));
  return [Math.hypot(x - ax - t * dx, y - ay - t * dy), t];
};

// Signed distance to a polygon (negative inside).
function polygon(x, y, points) {
  let distance = Infinity, inside = false;
  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    const [ax, ay] = points[j], [bx, by] = points[i];
    distance = Math.min(distance, segment(x, y, ax, ay, bx, by)[0]);
    if ((ay > y) !== (by > y) && x < ((bx - ax) * (y - ay)) / (by - ay) + ax) inside = !inside;
  }
  return inside ? -distance : distance;
}

// A horn: an arc that gets thinner towards the tip.
function horn(x, y, cx, cy, radius, from, to, thick, thin) {
  let best = Infinity;
  const steps = 48;
  for (let i = 0; i < steps; i++) {
    const a = from + ((to - from) * i) / steps, b = from + ((to - from) * (i + 1)) / steps;
    const [d, t] = segment(x, y, cx + radius * Math.cos(a), cy + radius * Math.sin(a), cx + radius * Math.cos(b), cy + radius * Math.sin(b));
    const width = thick + ((thin - thick) * (i + t)) / steps;
    best = Math.min(best, d - width);
  }
  return best;
}

const mirror = (points) => points.map(([x, y]) => [N - x, y]);
const HEAD = [[384, 372], [640, 372], [612, 600], [566, 786], [458, 786], [412, 600]];
const EAR = [[404, 452], [268, 468], [312, 548], [410, 536]];
const BEARD = [[478, 800], [546, 800], [512, 912]];
const EYE = [[432, 508], [486, 520], [484, 540], [430, 528]];
const NOSE = [[484, 716], [540, 716], [512, 748]];
const DEG = Math.PI / 180;

function shapes(x, y) {
  const horns = Math.min(
    horn(x, y, 292, 372, 150, 0, -232 * DEG, 50, 12),
    horn(x, y, N - 292, 372, 150, Math.PI, Math.PI + 232 * DEG, 50, 12),
  );
  const white = Math.min(
    polygon(x, y, HEAD) - 34,
    polygon(x, y, EAR) - 14, polygon(x, y, mirror(EAR)) - 14,
    polygon(x, y, BEARD) - 8,
  );
  const dark = Math.min(polygon(x, y, EYE) - 6, polygon(x, y, mirror(EYE)) - 6, polygon(x, y, NOSE) - 8);
  return { horns, white, dark };
}

const cover = (d) => Math.max(0, Math.min(1, 0.5 - d));
const mix = (c, k, a) => c.map((v, i) => v * (1 - a) + k[i] * a);
const pixels = Buffer.alloc(N * N * 4);
for (let y = 0; y < N; y++) {
  for (let x = 0; x < N; x++) {
    const px = x + 0.5, py = y + 0.5;
    const qx = Math.abs(px - N / 2) - (N / 2 - 200), qy = Math.abs(py - N / 2) - (N / 2 - 200);
    const box = Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - 200;
    const { horns, white, dark } = shapes(px, py - 8);
    let c = mix(BG, GOLD, cover(horns));
    c = mix(c, BG, cover(white - 14));
    c = mix(c, WHITE, cover(white));
    c = mix(c, BG, cover(dark));
    const i = (y * N + x) * 4;
    pixels[i] = c[0]; pixels[i + 1] = c[1]; pixels[i + 2] = c[2]; pixels[i + 3] = Math.round(255 * cover(box));
  }
}

const raw = Buffer.alloc(N * (N * 4 + 1));
for (let y = 0; y < N; y++) pixels.copy(raw, y * (N * 4 + 1) + 1, y * N * 4, (y + 1) * N * 4);
const crc = (bytes) => { let c = ~0; for (const v of bytes) { c ^= v; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); } return ~c >>> 0; };
const chunk = (type, data) => {
  const body = Buffer.concat([Buffer.from(type), data]);
  const out = Buffer.alloc(8 + body.length);
  out.writeUInt32BE(data.length); body.copy(out, 4); out.writeUInt32BE(crc(body), 4 + body.length);
  return out;
};
const head = Buffer.alloc(13);
head.writeUInt32BE(N); head.writeUInt32BE(N, 4); head[8] = 8; head[9] = 6;
writeFileSync(new URL('../.claude-plugin/icon.png', import.meta.url), Buffer.concat([
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', head), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0)),
]));
