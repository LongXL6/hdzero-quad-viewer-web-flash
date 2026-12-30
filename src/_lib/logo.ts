import { checkTemplate, readWords, WORDS, writeWords } from "./logo-frames";

export const LOGO_WIDTH = 1136;
export const LOGO_HEIGHT = 160;
const PIXELS = LOGO_WIDTH * LOGO_HEIGHT;

// The fixed V10 palette decoded from the FPGA, in physical slot order.
const PALETTE = [
  0x000000, 0x020302, 0x0d110a, 0x1a2213, 0x27331d, 0x334525, 0x425630,
  0x566546, 0x4f7733, 0x54983c, 0x697d54, 0x5d9d42, 0x59a340, 0x66a146,
  0x6da44b, 0x72a74f, 0x809568, 0x78ab54, 0x7dbf44, 0x7fae5a, 0x81c149,
  0x86b15f, 0x87c34f, 0x86b85f, 0x86cc49, 0x8db666, 0x8dc556, 0x93bb6c,
  0x93c85e, 0x98ae81, 0x94d159, 0x99bf73, 0x98ca65, 0x9dcc6b, 0x9fc378,
  0xa1ce70, 0x9fd668, 0xa4c57f, 0xa5cf76, 0xa9c885, 0xa9d27c, 0xa9da75,
  0xaecc8b, 0xaed483, 0xb3d68a, 0xb4d093, 0xb5df85, 0xb6d890, 0xbad995,
  0xbbd69c, 0xbedc9b, 0xbee493, 0xc1dca2, 0xc5dea8, 0xc6e6a0, 0xc9e1ae,
  0xcbe4ad, 0xcde4b4, 0xcfebae, 0xd4edb8, 0xdbf4bf,
].map((rgb) => [rgb >> 16, (rgb >> 8) & 255, rgb & 255]);

export type EncodedLogo = {
  readonly words: Uint16Array;
  readonly rgba: Uint8ClampedArray<ArrayBuffer>;
  readonly records: number;
};

function decode(words: Uint16Array): EncodedLogo {
  const records = words.indexOf(0);
  if (
    words.length !== WORDS ||
    records < 0 ||
    words.subarray(records).some(Boolean)
  ) {
    throw new Error("开机图缺少有效的结束标记。");
  }
  const rgba = new Uint8ClampedArray(PIXELS * 4);
  let offset = 0;
  for (let i = 0; i < records; i++) {
    const word = words[i];
    const slot = word & 15;
    // Foreground borrows the high length bits for 4 banks of 15 colours.
    const length = (word >> 4) & (slot ? 63 : 255);
    if (
      word >= 4096 ||
      length < 2 ||
      (offset % LOGO_WIDTH) + length > LOGO_WIDTH ||
      offset + length > PIXELS
    ) {
      throw new Error("开机图色段过短、越界或跨行。");
    }
    const [r, g, b] = PALETTE[slot ? slot + 15 * (word >> 10) : 0];
    for (let n = 0; n < length; n++, offset++) {
      rgba[4 * offset] = r;
      rgba[4 * offset + 1] = g;
      rgba[4 * offset + 2] = b;
      rgba[4 * offset + 3] = 255;
    }
  }
  if (offset !== PIXELS) throw new Error("开机图未完整覆盖 160 行。");
  return { rgba, records, words };
}

function pack(slots: Uint8Array) {
  const words = new Uint16Array(WORDS);
  let count = 0;
  for (let i = 0; i < PIXELS; ) {
    const color = slots[i];
    const bank = color ? Math.floor((color - 1) / 15) : 0;
    const max = color ? 63 : 255;
    let end = i + 1;
    while (end % LOGO_WIDTH && slots[end] === color) end++;
    while (i < end) {
      if (count >= WORDS - 1) return null; // Reserve the zero terminator.
      // Split 64 as 62 + 2 so the last segment is never a single pixel.
      const n = end - i === max + 1 ? max - 1 : Math.min(end - i, max);
      if (n < 2) throw new Error("开机图出现单像素色段。");
      words[count++] = (bank << 10) | (n << 4) | (color - 15 * bank);
      i += n;
    }
  }
  return words;
}

// Find the minimum-error row with two-pixel minimum runs. Increasing the
// colour-change cost merges detail until the frame fits 4095 records.
function fit(rgba: Uint8ClampedArray) {
  const k = PALETTE.length;
  const spans: Array<[number, number]> = [];
  const pixels = new Uint8Array(PIXELS * 3);
  for (let row = 0; row < PIXELS; row += LOGO_WIDTH) {
    let left = row + LOGO_WIDTH,
      right = row;
    for (let i = row; i < row + LOGO_WIDTH; i++) {
      const alpha = rgba[4 * i + 3];
      if (alpha < 16) continue;
      const r = (pixels[3 * i] = Math.round((rgba[4 * i] * alpha) / 255));
      const g = (pixels[3 * i + 1] = Math.round(
        (rgba[4 * i + 1] * alpha) / 255,
      ));
      const b = (pixels[3 * i + 2] = Math.round(
        (rgba[4 * i + 2] * alpha) / 255,
      ));
      if (r || g || b) {
        left = Math.min(i, left);
        right = i + 1;
      }
    }
    if (left < right)
      spans.push([
        Math.max(row, left - 2),
        Math.min(row + LOGO_WIDTH, right + 2),
      ]);
  }
  if (!spans.length)
    throw new Error("开机图在黑底上不可见，请选择明亮的图案。");

  const errors = new Float32Array(
    spans.reduce((size, [a, b]) => size + (b - a) * k, 0),
  );
  let pos = 0;
  for (const [a, end] of spans) {
    for (let i = a; i < end; i++) {
      const r = pixels[3 * i],
        g = pixels[3 * i + 1],
        b = pixels[3 * i + 2];
      const weight = 0.45 + (0.55 * rgba[4 * i + 3]) / 255;
      for (let c = 0; c < k; c++) {
        const p = PALETTE[c];
        const cost =
          2 * (r - p[0]) ** 2 + 4 * (g - p[1]) ** 2 + 3 * (b - p[2]) ** 2;
        errors[pos++] =
          !(r || g || b) && c ? Infinity : Math.round(cost * weight);
      }
    }
  }

  const starts = new Uint8Array(LOGO_WIDTH * k);
  const winner = new Uint8Array(LOGO_WIDTH);
  const scores = new Float64Array(k);
  function attempt(penalty: number) {
    const slots = new Uint8Array(PIXELS);
    let offset = 0;
    for (const [a, b] of spans) {
      scores.fill(Infinity);
      let last = 0,
        before = Infinity;
      for (let x = 0; x < b - a; x++) {
        let best = Infinity;
        for (let c = 0; c < k; c++, offset++) {
          // Start a new pair ending here, or extend the previous run.
          const change = x ? before + penalty + errors[offset - k] : Infinity;
          starts[x * k + c] = Number(change < scores[c]);
          const score = (scores[c] =
            Math.min(scores[c], change) + errors[offset]);
          if (score < best) {
            best = score;
            winner[x] = c;
          }
        }
        before = last;
        last = best;
      }
      let x = b - a - 1,
        c = winner[x];
      while (x >= 0) {
        slots[a + x] = c;
        if (starts[x * k + c]) {
          slots[a + x - 1] = c;
          x -= 2;
          c = winner[x];
        } else x--;
      }
    }
    return pack(slots);
  }
  const exact = attempt(0);
  if (exact) return exact;
  let low = 0,
    high = 256,
    best = attempt(high);
  while (!best) {
    low = high;
    high *= 4;
    if (high > 1e10) throw new Error("图案超出 4095 色段，请缩小或简化图案。");
    best = attempt(high);
  }
  for (let n = 0; n < 10 && high - low > 1; n++) {
    const mid = Math.floor((low + high) / 2);
    const candidate = attempt(mid);
    if (candidate) {
      high = mid;
      best = candidate;
    } else low = mid;
  }
  return best;
}

// A syntactically valid fit can erase whole letters to stay within the budget.
// Estimate the cost of retaining the bright silhouette before spending records
// on shade changes. This estimate guides sizing only, never authorizes a write.
function foreground(rgba: Uint8ClampedArray, i: number) {
  return Math.max(rgba[i], rgba[i + 1], rgba[i + 2]) * rgba[i + 3] >= 100 * 255;
}

export function silhouetteRecords(rgba: Uint8ClampedArray): number {
  let records = 0;
  for (let row = 0; row < PIXELS; row += LOGO_WIDTH) {
    let lit = false,
      length = 0;
    for (let pixel = row; pixel < row + LOGO_WIDTH; pixel++) {
      const i = 4 * pixel;
      const next = foreground(rgba, i);
      if (next !== lit || length === (lit ? 63 : 255)) {
        if (length) records++;
        length = 0;
        lit = next;
      }
      length++;
    }
    records++;
  }
  return records;
}

export function solidSlots(rgba: Uint8ClampedArray) {
  if (rgba.length !== PIXELS * 4)
    throw new Error("开机图需为 1136 × 160 RGBA 像素。");
  const slots = new Uint8Array(PIXELS);
  for (let row = 0; row < PIXELS; row += LOGO_WIDTH) {
    const end = row + LOGO_WIDTH;
    for (let i = row; i < end; i++) if (foreground(rgba, 4 * i)) slots[i] = 35;
    // Expand single-pixel holes rather than bridging the gap between letters.
    for (let i = row; i < end; i++) {
      if (
        !slots[i] &&
        (i === row || slots[i - 1]) &&
        (i === end - 1 || slots[i + 1])
      ) {
        slots[i === end - 1 ? i - 1 : i + 1] = 0;
      }
    }
    for (let i = row; i < end; i++) {
      if ((i === row || !slots[i - 1]) && (i === end - 1 || !slots[i + 1]))
        slots[i] = 0;
    }
  }
  return slots;
}

function solidWords(rgba: Uint8ClampedArray) {
  const words = pack(solidSlots(rgba));
  if (!words) throw new Error("纯色字标超过 4095 段，请缩小图案。");
  return words;
}

export function encodeLogo(
  rgba: Uint8ClampedArray,
  solid = false,
): EncodedLogo {
  if (rgba.length !== PIXELS * 4)
    throw new Error("开机图需为 1136 × 160 RGBA 像素。");
  const logo = decode(solid ? solidWords(rgba) : fit(rgba));
  return checkVisibility(rgba, logo, solid);
}

export function checkVisibility(
  rgba: Uint8ClampedArray,
  logo: EncodedLogo,
  solid: boolean,
) {
  let bright = 0,
    lost = 0,
    ink = 0;
  let missing = 0,
    longest = 0;
  for (let i = 0; i < rgba.length; i += 4) {
    if (i % (4 * LOGO_WIDTH) === 0) missing = 0;
    const level =
      (Math.max(rgba[i], rgba[i + 1], rgba[i + 2]) * rgba[i + 3]) / 255;
    missing = level >= 100 && logo.rgba[i + 1] < 0.45 * level ? missing + 1 : 0;
    longest = Math.max(longest, missing);
    const visible = logo.rgba[i] !== 0;
    if (visible) ink++;
    if (level >= (solid ? 100 : 32)) {
      bright++;
      if (!visible) lost++;
    }
  }
  if (!ink || lost > 0.85 * bright)
    throw new Error("编码后图案几乎消失，请加粗笔画或简化图案。");
  if (longest >= 12 || lost > 0.1 * bright)
    throw new Error("当前尺寸会丢失笔画，请缩小图案后重新预览。");
  return logo;
}

export async function decodeV10(current: Uint8Array): Promise<EncodedLogo> {
  const snapshot = new Uint8Array(current);
  await checkTemplate(snapshot);
  return decode(readWords(snapshot));
}

export async function validateV10(current: Uint8Array): Promise<void> {
  await decodeV10(current);
}

export async function patchLogo(
  current: Uint8Array,
  logo: EncodedLogo,
): Promise<Uint8Array> {
  const image = new Uint8Array(current);
  const expected = decode(new Uint16Array(logo.words));
  if (
    expected.records !== logo.records ||
    expected.rgba.length !== logo.rgba.length ||
    expected.rgba.some((v, i) => v !== logo.rgba[i]) ||
    !expected.words.some((w) => w & 15)
  ) {
    throw new Error("图案与预览不一致，请重新生成。");
  }
  await validateV10(image);
  writeWords(image, expected.words);
  const result = await decodeV10(image);
  if (result.words.some((v, i) => v !== expected.words[i]))
    throw new Error("开机图合成回读不一致。");
  return image;
}
