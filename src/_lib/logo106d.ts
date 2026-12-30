import { crc16, WORDS } from "./logo-frames";
import {
  checkVisibility,
  solidSlots,
  LOGO_HEIGHT,
  LOGO_WIDTH,
  type EncodedLogo,
} from "./logo";

export const SPAN_106D = 28 * 65536;
const PIXELS = LOGO_WIDTH * LOGO_HEIGHT;
const MAX_RUN = 182;
const FRAME = 35;
// In 0000106d, RAM banks 13–15 start in lane 0. V10 uses a different map.
const START = 0x14da73 + FRAME * (1 + 13 * 256);
const END = START + FRAME * 3 * 256;
const TEMPLATE =
  "d592df407abf52772825ca57c76ea6006f99dd00ca0476bfc9ef49d76f3b4c67";

async function checkTemplate(image: Uint8Array) {
  if (image.length !== SPAN_106D)
    throw new Error("0000106d 需要完整的 28 块 FPGA 数据。");

  // Mask independently of visitBits. Only half of the colour bank is used.
  // Hash everything else, including adjacent configuration bits and padding.
  const normalized = new Uint8Array(image);
  const color = [0xcc, 0xcc, 0xcc, 0xcc, 0x0c, 0xcc, 0xcc, 0xcc, 0xc0];
  const length = [0xff, 0xff, 0xff, 0xff, 0x0f, 0xff, 0xff, 0xff, 0xf0];
  for (let p = START; p < END; p += FRAME) {
    if (crc16(image, p) !== (image[p + 27] | (image[p + 28] << 8)))
      throw new Error("0000106d 开机图帧 CRC 校验失败。");
    const mask = p < START + FRAME * 256 ? color : length;
    for (let i = 0; i < mask.length; i++) normalized[p + i] &= ~mask[i];
    normalized.fill(0, p + 27, p + 29);
  }
  const hash = await crypto.subtle.digest("SHA-256", normalized);
  const hex = Array.from(new Uint8Array(hash), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  if (hex !== TEMPLATE) throw new Error("与已验证的 0000106d 固件模板不符。");
}

// Bits 0–1 are the colour index. Four subsequent pairs hold the run length.
function visitBits(
  visit: (word: number, bit: number, pos: number, mask: number) => void,
) {
  for (let word = 0; word < WORDS; word++) {
    for (let pair = 0; pair < 5; pair++) {
      const bank = (pair + 1) >> 1;
      const addr = bank === 0 ? word : 2 * word + ((pair - 1) & 1);
      const row = ((addr >> 5) & 63) + ((addr & 8) << 4) + ((addr & 16) << 2);
      const frame = START + FRAME * (256 * bank + row);
      const first = (addr & 7) * 8 + (addr & 4) + (addr >> 11);
      for (let k = 0; k < 2; k++) {
        const lane = first + 4 * k;
        visit(word, pair * 2 + k, frame + (lane >> 3), 128 >> (lane & 7));
      }
    }
  }
}

function decode(words: Uint16Array): EncodedLogo {
  const records = words.indexOf(0);
  if (
    words.length !== WORDS ||
    records < 0 ||
    words.subarray(records).some(Boolean)
  )
    throw new Error("0000106d 开机图结束标记无效。");
  const rgba = new Uint8ClampedArray(PIXELS * 4);
  let offset = 0;
  for (let i = 0; i < records; i++) {
    const color = words[i] & 3;
    const length = words[i] >> 2;
    if (
      color > 2 ||
      length < 2 ||
      length > MAX_RUN ||
      (offset % LOGO_WIDTH) + length > LOGO_WIDTH ||
      offset + length > PIXELS
    )
      throw new Error("0000106d 开机图色段无效或跨行。");
    // Slot 2 is present in the original artwork. New art uses only 0 and 1.
    const level = color === 2 ? 130 : color * 255;
    for (let j = 0; j < length; j++, offset++) {
      rgba.fill(level, 4 * offset, 4 * offset + 3);
      rgba[4 * offset + 3] = 255;
    }
  }
  if (offset !== PIXELS) throw new Error("0000106d 开机图未完整覆盖 160 行。");
  return { words, records, rgba };
}

export function encode106d(rgba: Uint8ClampedArray): EncodedLogo {
  // Use the same silhouette, but never apply V10's 63-pixel foreground
  // limit to this layout. Both foreground and background can reach 182.
  const silhouette = solidSlots(rgba);
  const words = new Uint16Array(WORDS);
  let count = 0;
  for (let i = 0; i < PIXELS; ) {
    const color = Number(silhouette[i] !== 0);
    let end = i + 1;
    while (end % LOGO_WIDTH && Number(silhouette[end] !== 0) === color) end++;
    while (i < end) {
      const remaining = end - i;
      const n =
        remaining === MAX_RUN + 1 ? MAX_RUN - 1 : Math.min(MAX_RUN, remaining);
      if (count >= WORDS - 1)
        throw new Error("0000106d 黑白图超过 4095 段，请缩小图案。");
      words[count++] = (n << 2) | color;
      i += n;
    }
  }
  return checkVisibility(rgba, decode(words), true);
}

export async function decode106d(image: Uint8Array): Promise<EncodedLogo> {
  const snapshot = new Uint8Array(image);
  await checkTemplate(snapshot);
  const words = new Uint16Array(WORDS);
  visitBits((word, bit, pos, mask) => {
    if (snapshot[pos] & mask) words[word] |= 1 << bit;
  });
  return decode(words);
}

export async function patch106d(
  image: Uint8Array,
  logo: EncodedLogo,
): Promise<Uint8Array> {
  const output = new Uint8Array(image);
  const expected = decode(new Uint16Array(logo.words));
  if (
    expected.records !== logo.records ||
    expected.rgba.length !== logo.rgba.length ||
    expected.rgba.some((v, i) => v !== logo.rgba[i]) ||
    expected.words.some((w) => w & 2) ||
    !expected.words.some((w) => w & 1)
  )
    throw new Error("请重新生成有效的 0000106d 黑白开机图预览。");

  await decode106d(output);
  visitBits((word, bit, pos, mask) => {
    output[pos] =
      (output[pos] & ~mask) | (expected.words[word] & (1 << bit) ? mask : 0);
  });
  for (let p = START; p < END; p += FRAME) {
    const crc = crc16(output, p);
    output[p + 27] = crc & 255;
    output[p + 28] = crc >> 8;
  }
  const result = await decode106d(output);
  if (result.words.some((v, i) => v !== expected.words[i]))
    throw new Error("0000106d 开机图合成回读不一致。");
  return output;
}
