// Ported from QuadViewer preflight/input.js.
// Product limits, independent of the FPGA. No native decoder sees a file before
// its container, width, height and static-image policy have been checked.
const uploadLimits = Object.freeze({
  bytes: 12 * 1024 * 1024,
  edge: 8192,
  pixels: 16000000,
});
function refusal(code: string, message: string): never {
  throw Object.assign(new Error(message), { code });
}
function checkSize(n: number) {
  if (n > uploadLimits.bytes)
    refusal("file-size", "文件超过 12 MiB，请先压缩。");
  if (!Number.isSafeInteger(n) || n < 1)
    refusal("empty", "文件为空，请重新选择。");
}
function checkDimensions(w: number, h: number) {
  if (
    !Number.isInteger(w) ||
    !Number.isInteger(h) ||
    w < 1 ||
    h < 1 ||
    w > uploadLimits.edge ||
    h > uploadLimits.edge ||
    w * h > uploadLimits.pixels
  ) {
    refusal(
      "dimensions",
      "请将长边缩到 8192 像素以内，总像素控制在 1600 万以内。",
    );
  }
}
const crcTable = Uint32Array.from({ length: 256 }, (_, n) => {
  for (let k = 0; k < 8; k++) n = (n >>> 1) ^ (n & 1 ? 0xedb88320 : 0);
  return n;
});
function pngCrc(bytes: Uint8Array, start: number, end: number) {
  let crc = 0xffffffff;
  for (let k = start; k < end; k++)
    crc = (crc >>> 8) ^ crcTable[(crc ^ bytes[k]) & 255];
  return (crc ^ 0xffffffff) >>> 0;
}
export function inspectFile(bytes: Uint8Array, type = "") {
  checkSize(bytes.length);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const label = (start: number, n = 4) =>
    String.fromCharCode(...bytes.subarray(start, start + n));
  const u32 = (p: number, le = false) => dv.getUint32(p, le);
  const u24 = (p: number) =>
    bytes[p] | (bytes[p + 1] << 8) | (bytes[p + 2] << 16);
  function bad(): never {
    return refusal("invalid-file", "图片结构不完整或损坏，请重新导出静态图。");
  }
  const animated = () =>
    refusal("animation", "开机图只支持静态图片，请先选一帧导出。");
  function done(mime: string, w: number, h: number) {
    if (
      type &&
      type !== "application/octet-stream" &&
      type.toLowerCase() !== mime
    ) {
      refusal("mime", "图片类型与文件内容不符，请重新导出。");
    }
    checkDimensions(w, h);
    return { mime, width: w, height: h };
  }
  if (label(0, 8) === "\x89PNG\r\n\x1a\n") {
    if (bytes.length < 33 || label(12) !== "IHDR" || u32(8) !== 13) bad();
    const w = u32(16),
      h = u32(20);
    checkDimensions(w, h);
    let data = false;
    for (let p = 8, chunks = 0; p + 12 <= bytes.length; ) {
      const len = u32(p),
        tag = label(p + 4),
        next = p + 12 + len;
      if (
        ++chunks > 8192 ||
        next > bytes.length ||
        pngCrc(bytes, p + 4, next - 4) !== u32(next - 4)
      )
        bad();
      if (tag === "acTL" || tag === "fcTL" || tag === "fdAT") animated();
      if (tag === "IHDR" && p !== 8) bad();
      if (tag === "IDAT" && len) data = true;
      if (tag === "IEND") {
        if (len || next !== bytes.length || !data) bad();
        return done("image/png", w, h);
      }
      p = next;
    }
    bad();
  }
  if (label(0) === "RIFF" && label(8) === "WEBP") {
    if (u32(4, true) + 8 !== bytes.length) bad();
    let dims: [number, number] | null = null,
      canvas: [number, number] | null = null,
      p = 12;
    for (let chunks = 0; p + 8 <= bytes.length; ) {
      const tag = label(p),
        len = u32(p + 4, true),
        d = p + 8,
        next = d + len + (len & 1);
      if (++chunks > 8192 || next > bytes.length) bad();
      if (tag === "ANIM" || tag === "ANMF") animated();
      if (tag === "VP8X") {
        if (len !== 10 || p !== 12) bad();
        if (bytes[d] & 2) animated();
        canvas = [1 + u24(d + 4), 1 + u24(d + 7)];
        checkDimensions(...canvas);
      }
      if (tag === "VP8 " || tag === "VP8L") {
        if (dims || (!canvas && p !== 12)) bad();
        if (tag === "VP8 ") {
          if (len < 10 || bytes[d] & 1 || u24(d + 3) !== 0x2a019d) bad();
          dims = [
            dv.getUint16(d + 6, true) & 16383,
            dv.getUint16(d + 8, true) & 16383,
          ];
        } else {
          if (len < 5 || bytes[d] !== 47 || bytes[d + 4] & 224) bad();
          const bits = u32(d + 1, true);
          dims = [1 + (bits & 16383), 1 + ((bits >>> 14) & 16383)];
        }
        checkDimensions(...dims);
      }
      p = next;
    }
    if (
      !dims ||
      p !== bytes.length ||
      (canvas && canvas.some((v, i) => v !== dims[i]))
    )
      bad();
    return done("image/webp", ...dims);
  }
  if (bytes[0] === 255 && bytes[1] === 216) {
    if (bytes.length < 8 || bytes.at(-2) !== 255 || bytes.at(-1) !== 217) bad();
    let dims: [number, number] | null = null;
    for (let p = 2, chunks = 0; p + 3 < bytes.length; ) {
      if (++chunks > 8192 || bytes[p] !== 255) bad();
      while (bytes[p] === 255) p++;
      if (p + 3 > bytes.length) bad();
      const marker = bytes[p++],
        len = dv.getUint16(p);
      if (len < 2 || p + len > bytes.length || marker === 216 || marker === 217)
        bad();
      if (marker === 192 || marker === 193 || marker === 194) {
        if (
          len < 8 ||
          dims ||
          bytes[p + 2] !== 8 ||
          len !== 8 + 3 * bytes[p + 7]
        )
          bad();
        dims = [dv.getUint16(p + 5), dv.getUint16(p + 3)];
        checkDimensions(...dims);
      } else if (marker >= 192 && marker <= 207 && ![196, 204].includes(marker))
        bad();
      if (marker === 218) {
        if (!dims || len < 6 || p + len + 2 >= bytes.length) bad();
        return done("image/jpeg", ...dims);
      }
      p += len;
    }
    bad();
  }
  refusal("format", "请选择静态 PNG、JPEG 或 WebP 图片。");
}
export async function readImage(file: File) {
  checkSize(file.size);
  const bytes = new Uint8Array(await file.arrayBuffer());
  const head = inspectFile(bytes, file.type);
  let bitmap;
  try {
    bitmap = await createImageBitmap(new Blob([bytes], { type: head.mime }));
  } catch {
    refusal("decode", "浏览器无法读取图片，请重新导出 PNG。");
  }
  try {
    const w = bitmap.width,
      h = bitmap.height;
    checkDimensions(w, h);
    // The browser can rotate an EXIF-oriented JPEG by a quarter turn.
    if (
      !(
        (w === head.width && h === head.height) ||
        (w === head.height && h === head.width)
      )
    ) {
      refusal("decode-size", "图片头与解码尺寸不一致。");
    }
    return bitmap;
  } catch (error) {
    bitmap.close();
    throw error;
  }
}
