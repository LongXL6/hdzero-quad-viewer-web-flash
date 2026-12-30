import { patchLogo, validateV10, type EncodedLogo } from "./logo";

const block = 65536;
export const span = 27 * block;
const v10Size = 1705579;
const stockSize = 1704559;
const v9Size = 1705578;

// Image hashes and the last-page convention are from the V10 Windows package.
// Neither the device firmware nor a generic "write arbitrary file" path ships here.
const known = {
  stock: "5655cb5eb362c72d836d5c4c983237246f49c5347e2aa1d36d0ea154a361eed1",
  V5: "428118e94205ec3a48e8e9421df2cbf745c727e53f845ff69d6b57fc6d973b3c",
  V9: "35d2bf13b2a58c945f633fe8a5fd06b2a4b8d89b15f1ad1b8c679abae012850d",
  V10: "fd71f0cd9220b7f3d639c05b4b9195da64696bb710c723112122bf50cc4ad48b",
};

export async function digest(bytes: Uint8Array) {
  const hash = await crypto.subtle.digest("SHA-256", bytes.slice());
  return Array.from(new Uint8Array(hash), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}
export type Version = keyof typeof known;

function checkPadding(data: Uint8Array, size: number) {
  const pad = data[size];
  const end = Math.ceil(size / 256) * 256;
  if (
    (pad !== 0 && pad !== 255) ||
    !data.subarray(size, end).every((x) => x === pad) ||
    !data.subarray(end).every((x) => x === 255)
  )
    throw new Error("固件末尾有未知数据，禁止写入。");
  return pad;
}

export async function identify(
  data: Uint8Array,
): Promise<{ version: Version; pad: number }> {
  if (data.length !== span) throw new Error("FPGA 区长度不正确。");
  const legacy = await digest(data.subarray(0, stockSize));
  if (legacy === known.stock || legacy === known.V5)
    return {
      version: legacy === known.stock ? "stock" : "V5",
      pad: checkPadding(data, stockSize),
    };
  if ((await digest(data.subarray(0, v9Size))) === known.V9)
    return { version: "V9", pad: checkPadding(data, v9Size) };
  await validateV10(data);
  return { version: "V10", pad: checkPadding(data, v10Size) };
}

export function changedBlocks(before: Uint8Array, after: Uint8Array) {
  const result: number[] = [];
  for (let start = 0; start < span; start += block) {
    for (let i = start; i < start + block; i++) {
      if (before[i] !== after[i]) {
        result.push(start);
        break;
      }
    }
  }
  return result;
}

export async function validateTransition(
  before: Uint8Array,
  after: Uint8Array,
) {
  const source = await identify(before);
  const target = await identify(after);
  if (target.version === "V9")
    throw new Error("V9 只允许识别，不能作为恢复目标。");
  if (source.pad !== target.pad)
    throw new Error("备份与设备的填充格式不同，禁止混用。");
  if (
    source.version === "V10" &&
    target.version === "V10" &&
    changedBlocks(before, after).some((start) => start !== 0x140000)
  )
    throw new Error("变化超出 V10 开机图所在的块。");
}

export async function loadFirmware(file: File) {
  if (![v10Size, stockSize, span].includes(file.size))
    throw new Error("请使用 V10 包内的 .bin 或本工具保存的 FPGA 备份。");
  return new Uint8Array(await file.arrayBuffer());
}

function padded(image: Uint8Array, pad: number) {
  const bytes = new Uint8Array(span).fill(255);
  bytes.set(image);
  bytes.fill(pad, image.length, Math.ceil(image.length / 256) * 256);
  return bytes;
}

export async function planLogo(
  current: Uint8Array,
  logo: EncodedLogo,
  template?: Uint8Array,
) {
  const { version, pad } = await identify(current);
  let base = current;
  if (version !== "V10") {
    if (
      !template ||
      template.length !== v10Size ||
      (await digest(template)) !== known.V10
    )
      throw new Error("首次安装需要 V10 包内未经修改的 longxl.bin。");
    base = padded(template, pad);
  }
  const desired = await patchLogo(base, logo);
  await validateTransition(current, desired);
  return desired;
}

export async function planRestore(current: Uint8Array, file: Uint8Array) {
  const { pad } = await identify(current);
  if (
    file.length !== span &&
    file.length !== stockSize &&
    file.length !== v10Size
  )
    throw new Error("无法识别恢复文件。");
  const desired = file.length === span ? file.slice() : padded(file, pad);
  await validateTransition(current, desired);
  return desired;
}
