import { digest } from "./images";
import type { EncodedLogo } from "./logo";
import { decode106d, patch106d, SPAN_106D } from "./logo106d";

const FULL_FLASH = 16 * 1024 * 1024;
const SECTOR = 4096;

export async function read106dBackup(file: File) {
  if (file.size !== SPAN_106D && file.size !== FULL_FLASH)
    throw new Error("请选择 0000106d 的 28 块备份或完整的 16 MiB FPGA 备份。");
  const image = new Uint8Array(await file.arrayBuffer());
  if (
    image.length !== file.size ||
    !image.subarray(SPAN_106D).every((v) => v === 255)
  )
    throw new Error("备份不完整或 28 块以外存在未知数据，无法预检。");
  return inspect106d(image.slice(0, SPAN_106D), "file");
}

export async function inspect106d(data: Uint8Array, source: "file" | "usb") {
  const current = new Uint8Array(data);
  const preview = await decode106d(current);
  return { current, preview, hash: await digest(current), source };
}

export type Inspection106d = Awaited<ReturnType<typeof inspect106d>>;

// Offline rehearsals have no programmer handle or write capability.
export async function rehearse106d(
  inspection: Inspection106d,
  logo: EncodedLogo,
) {
  const original = new Uint8Array(inspection.current);
  if ((await digest(original)) !== inspection.hash)
    throw new Error("预检数据已变化，请重新读取。");
  const target = await patch106d(original, logo);
  return {
    hash: await digest(target),
    ...(await validate106dTransition(original, target)),
  };
}

// Validate both layouts before comparing bytes. The fingerprint covers all
// non-logo bits, including the other settings sharing these 4 KiB sectors.
export async function validate106dTransition(
  before: Uint8Array,
  after: Uint8Array,
) {
  if (before.length !== SPAN_106D || after.length !== SPAN_106D)
    throw new Error("106D 换图和恢复都需要同一版本的 28 块数据。");
  const original = new Uint8Array(before);
  const target = new Uint8Array(after);
  const [source, desired] = await Promise.all([
    decode106d(original),
    decode106d(target),
  ]);
  for (const logo of [source, desired]) {
    if (!logo.words.some((word) => word & 3))
      throw new Error("106D 开机图为空，无法核对。");
  }
  // Slot 2 has only been validated in the factory artwork. Never
  // install custom colour experiments through the backup picker.
  for (const [image, logo] of [
    [original, source],
    [target, desired],
  ] as const) {
    if (
      logo.words.some((word) => word & 2) &&
      (await digest(image)) !==
        "c966234bdd2323237442be7c2883dec3879120b09613db00bd128ff3829f18e6"
    )
      throw new Error("106D 仅支持白色新图或已验证的原厂开机图。");
  }
  const sectors: number[] = [];
  let changed = 0;
  const simulated = original.slice();
  for (let addr = 0; addr < SPAN_106D; addr += SECTOR) {
    const previous = changed;
    for (let i = addr; i < addr + SECTOR; i++)
      if (target[i] !== original[i]) changed++;
    if (changed === previous) continue;
    if (addr < 0x16a000 || addr >= 0x171000)
      throw new Error("差异超出 0000106d 的开机图扇区，已停止。");
    sectors.push(addr);
    simulated.set(target.subarray(addr, addr + SECTOR), addr);
  }
  if (!simulated.every((value, i) => value === target[i]))
    throw new Error("离线合成与目标不一致。");
  for (const addr of sectors)
    simulated.set(original.subarray(addr, addr + SECTOR), addr);
  if (!simulated.every((value, i) => value === original[i]))
    throw new Error("离线还原与原始数据不一致。");
  return { changed, sectors };
}

export type Report106d = Awaited<ReturnType<typeof rehearse106d>>;
