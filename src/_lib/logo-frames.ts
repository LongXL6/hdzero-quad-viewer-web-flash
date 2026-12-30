// Programmer C, LongXL green V10. Each 35-byte RAM frame is shared with other
// configuration bits. Only the mapped 64 bits and the frame CRC belong to us.
const START = 0x140200;
const END = 0x146b00;
const FRAME = 35;
const IMAGE_BYTES = 1_705_579;
const SPAN = 27 * 65536;
const V10_TEMPLATE = "cc3f1f3450cd756ba8577e9e9db7d6ecead01532c9b547a7c6380a33e886ad4c";
export const WORDS = 4096;

export function crc16(image: Uint8Array, start: number) {
  let crc = 0;
  // The previous frame's six trailer bytes participate in the next CRC.
  for (let i = start - 6; i < start + 27; i++) {
    crc ^= image[i];
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xa001 : 0);
  }
  return crc;
}

export async function checkTemplate(image: Uint8Array) {
  if (image.length !== SPAN) throw new Error("FPGA 读取长度错误，需完整的 27 个区块。");
  const fill = image[IMAGE_BYTES];
  const pageEnd = Math.ceil(IMAGE_BYTES / 256) * 256;
  if ((fill !== 0 && fill !== 255) ||
      !image.subarray(IMAGE_BYTES, pageEnd).every(byte => byte === fill) ||
      !image.subarray(pageEnd).every(byte => byte === 255)) {
    throw new Error("FPGA 固件尾部存在未知数据，已停止。");
  }

  // Independent mask (not derived from the writer) keeps the shared nibbles
  // under the fixed SHA-256 even if the writer's addressing changes.
  const normalized = new Uint8Array(image.subarray(0, IMAGE_BYTES));
  for (let p = START; p < END; p += FRAME) {
    if (crc16(image, p) !== (image[p + 27] | (image[p + 28] << 8))) {
      throw new Error("开机图所在帧 CRC 校验失败，已停止。");
    }
    normalized.fill(0, p + 9, p + 13);
    normalized[p + 13] &= 0xf0;
    normalized.fill(0, p + 14, p + 17);
    normalized[p + 17] &= 0x0f;
    normalized.fill(0, p + 27, p + 29);
  }
  const hash = await crypto.subtle.digest("SHA-256", normalized);
  const hex = Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("");
  if (hex !== V10_TEMPLATE) throw new Error("未识别为绿色 V10 模板，无法仅替换开机图。");
}

// Three 4-bit banks encode colour and the two halves of the length field.
// Only colour RAM routes address bit 0 to the high end of the address bus.
function visitBits(visit: (word: number, bit: number, pos: number, mask: number) => void) {
  for (let bank = 0; bank < 3; bank++) {
    for (let word = 0; word < WORDS; word++) {
      const addr = bank === 0 ? (word >> 1) | ((word & 1) << 11) : word;
      const row = ((addr & 4) << 5) + ((addr & 8) << 3) + ((addr >> 4) & 63);
      const start = START + FRAME * (bank * 256 + row);
      const first = 72 + 16 * (addr & 3) + 4 * ((addr >> 1) & 1) + (addr >> 10);
      for (let bit = 0; bit < 4; bit++) {
        const lane = first + bit * 4;
        visit(word, 4 * bank + bit, start + (lane >> 3), 128 >> (lane & 7));
      }
    }
  }
}

export function readWords(image: Uint8Array) {
  const words = new Uint16Array(WORDS);
  visitBits((word, bit, pos, mask) => {
    if (image[pos] & mask) words[word] |= 1 << bit;
  });
  return words;
}

export function writeWords(image: Uint8Array, words: Uint16Array) {
  visitBits((word, bit, pos, mask) => {
    image[pos] = (image[pos] & ~mask) | (words[word] & (1 << bit) ? mask : 0);
  });
  for (let p = START; p < END; p += FRAME) {
    const crc = crc16(image, p);
    image[p + 27] = crc & 255;
    image[p + 28] = crc >> 8;
  }
}
