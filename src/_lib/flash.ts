import { changedBlocks, digest, span as SPAN, validateTransition } from "./images";
import { SPAN_106D } from "./logo106d";
import { validate106dTransition } from "./preflight106d";

export type Transfer = (bytes: Uint8Array) => Promise<Uint8Array>;
export type Programmer = {
  run<T>(callback: (transfer: Transfer) => Promise<T>): Promise<T>;
};
export type Progress = (stage: string, fraction: number) => void;

// The V10 programmer owns only 27 blocks of the FPGA flash, not the whole chip.
const BLOCK = 64 * 1024;
const SECTOR = 4096;
const PAGE = 256;
const BUSY = 1;
const WEL = 2;

export class WriteInterrupted extends Error {
  constructor(cause: unknown) {
    const reason = cause instanceof Error ? cause.message : "设备通信异常";
    super(`写入未确认完成，请保持供电和 USB 连接，保留备份，勿重新上电或盲目重试。${reason}`, { cause });
    this.name = "WriteInterrupted";
  }
}

function equal(a: Uint8Array, b: Uint8Array) {
  return a.length === b.length && a.every((byte, i) => byte === b[i]);
}

function command(opcode: number, address: number, size: number) {
  const frame = new Uint8Array(4 + size);
  frame.set([opcode, address >>> 16, address >>> 8, address]);
  return frame;
}

function flashChip(transfer: Transfer, profile: "legacy" | "106d" = "legacy") {
  const strict = profile === "106d";

  async function send(frame: Uint8Array) {
    const length = frame.byteLength;
    const reply = await transfer(frame);
    if (reply.byteLength !== length) throw new Error("SPI 返回长度不符。");
    return reply;
  }

  async function status(opcode: number) {
    return (await send(Uint8Array.of(opcode, 0)))[1];
  }

  async function ready() {
    const deadline = performance.now() + 30_000;
    for (;;) {
      const value = await status(0x05);
      if (!(value & BUSY)) return value;
      if (performance.now() >= deadline) throw new Error("等待芯片就绪超时。");
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
  }

  async function identify() {
    const id = await send(Uint8Array.of(0x9f, 0, 0, 0));
    if (id[1] !== 0xef || id[2] !== 0x40 || id[3] !== 0x18) {
      throw new Error("芯片 ID 与 Quad Viewer FPGA 不匹配，已停止。");
    }
    const sr1 = await ready();
    if (strict && sr1 !== 0) throw new Error("106D 芯片存在写保护或异常状态，已停止。");
  }

  async function checkWritable() {
    // W25Q128JV SR1 BP/WEL, SR2 SUS/CMP, SR3 WPS. Never clear protection bits.
    const sr1 = await ready();
    const sr2 = await status(0x35);
    const sr3 = await status(0x15);
    if ((strict ? sr1 !== 0 : sr1 & (0x1c | WEL)) || (sr2 & 0xc0) || (sr3 & 0x04)) {
      throw new Error("芯片存在写保护或异常状态，已停止。");
    }
  }

  async function read(start: number, length: number, report?: (fraction: number) => void) {
    const data = new Uint8Array(length);
    for (let i = 0; i < length; i += PAGE) {
      const reply = await send(command(0x03, start + i, PAGE));
      data.set(reply.subarray(4), i);
      if ((i + PAGE) % (64 * PAGE) === 0) report?.((i + PAGE) / length);
    }
    return data;
  }

  async function modify(frame: Uint8Array, onIssue?: () => void) {
    if (strict) {
      // Match the native 106d writer: only 4 KiB erase and aligned page
      // programs inside the seven logo sectors. Never fall back to 0xd8.
      const address = (frame[1] << 16) | (frame[2] << 8) | frame[3];
      const erase = frame[0] === 0x20 && frame.length === 4 && address % SECTOR === 0;
      const program = frame[0] === 0x02 && frame.length === PAGE + 4 && address % PAGE === 0;
      if (address < 0x16a000 || address >= 0x171000 || !(erase || program))
        throw new Error("106D 擦写范围或指令错误。");
      if ((await ready()) !== 0) throw new Error("106D 芯片状态异常，已停止。");
      // A failed transfer can leave write enable latched.
      onIssue?.();
    }
    await send(Uint8Array.of(0x06));
    const enabled = await status(0x05);
    if ((strict ? enabled : enabled & (BUSY | WEL)) !== WEL) throw new Error("芯片写使能失败。");
    if (!strict) onIssue?.();
    await send(frame);
    // Erase and program both clear WEL. A lost command may leave it set.
    const complete = await ready();
    if (strict ? complete !== 0 : complete & WEL) throw new Error("芯片未完成擦写指令。");
  }

  async function writeBlock(
    address: number,
    data: Uint8Array,
    onIssue: () => void,
    report: (fraction: number) => void,
  ) {
    await modify(command(0xd8, address, 0), onIssue);
    const erased = await read(address, BLOCK);
    if (!erased.every((byte) => byte === 0xff)) throw new Error("擦除校验失败。");
    for (let i = 0; i < BLOCK; i += PAGE) {
      const page = command(0x02, address + i, PAGE);
      page.set(data.subarray(i, i + PAGE), 4);
      await modify(page);
      if ((i + PAGE) % (16 * PAGE) === 0) report((i + PAGE) / BLOCK);
    }
    if (!equal(await read(address, BLOCK), data)) throw new Error("单块回读校验失败。");
  }

  async function writeSector106d(
    address: number,
    original: Uint8Array,
    target: Uint8Array,
    onIssue: () => void,
    report: (fraction: number) => void,
  ) {
    if (!strict || original.length !== SECTOR || target.length !== SECTOR)
      throw new Error("106D 扇区长度或型号错误。");
    if (!equal(await read(address, SECTOR), original))
      throw new Error("当前扇区与备份不一致，已停止。");
    await modify(command(0x20, address, 0), onIssue);
    if (!(await read(address, SECTOR)).every((byte) => byte === 0xff))
      throw new Error("扇区擦除校验失败。");
    for (let i = 0; i < SECTOR; i += PAGE) {
      const data = target.subarray(i, i + PAGE);
      const page = command(0x02, address + i, PAGE);
      page.set(data, 4);
      await modify(page);
      if (!equal(await read(address + i, PAGE), data))
        throw new Error("单页回读校验失败。");
      report((i + PAGE) / SECTOR);
    }
    if (!equal(await read(address, SECTOR), target)) throw new Error("扇区回读校验失败。");
  }

  return { identify, checkWritable, read, writeBlock, writeSector106d };
}

export async function inspectFlash(device: Programmer, progress: Progress): Promise<Uint8Array> {
  const result = await device.run(async (transfer) => {
    const chip = flashChip(transfer);
    progress("识别 FPGA 芯片", 0);
    await chip.identify();
    const prefix = await chip.read(0, SPAN, (n) => progress("第一次读取固件", n * 0.48));
    // The first 64 KiB are invariant on 106d. This hint only extends the
    // read. The full template and frame CRCs are checked before preview.
    let first = prefix;
    const headHash = await digest(prefix.subarray(0, BLOCK));
    if (headHash === "7f58ffe09d5451286a61730fa999ad2d5021c37a630fb539e3f2748b14643ffd") {
      first = new Uint8Array(SPAN_106D);
      first.set(prefix);
      first.set(await chip.read(SPAN, SPAN_106D - SPAN), SPAN);
    }
    const second = await chip.read(0, first.length, (n) => progress("第二次读取固件", 0.5 + n * 0.49));
    if (!equal(first, second)) throw new Error("两次读取不一致，请检查 USB 和供电。");
    return first;
  });
  progress("两次读取一致", 1);
  return result;
}

export async function writeFlash(
  device: Programmer,
  verifiedBackup: Uint8Array,
  desired: Uint8Array,
  progress: Progress,
): Promise<void> {
  if (verifiedBackup.length !== SPAN || desired.length !== SPAN) throw new Error("固件或备份长度错误。");
  // Snapshot both inputs before the first await, including views backed by a shared buffer.
  const before = new Uint8Array(verifiedBackup);
  const after = new Uint8Array(desired);
  await validateTransition(before, after);
  const blocks = changedBlocks(before, after);
  if (!blocks.length) throw new Error("设备固件与目标一致，无需写入。");

  let issued = false;
  try {
    await device.run(async (transfer) => {
      const chip = flashChip(transfer);
      progress("重新识别 FPGA 芯片", 0);
      await chip.identify();
      const current = await chip.read(0, SPAN, (n) => progress("写入前核对备份", n * 0.25));
      if (!equal(current, before)) throw new Error("当前设备与备份不一致，请重新读取。");
      await chip.checkWritable();
      for (const [index, address] of blocks.entries()) {
        const label = `擦写并校验第 ${index + 1} / ${blocks.length} 块`;
        const report = (n: number) => progress(label, 0.25 + ((index + n) / blocks.length) * 0.5);
        report(0);
        await chip.writeBlock(address, after.subarray(address, address + BLOCK), () => { issued = true; }, report);
      }
      const result = await chip.read(0, SPAN, (n) => progress("回读全部 27 块", 0.75 + n * 0.24));
      if (!equal(result, after)) throw new Error("完整回读校验失败。");
    });
  } catch (error) {
    // A failed USB transfer may already have erased the first block. Never retry.
    if (issued) throw new WriteInterrupted(error);
    throw error;
  }
  progress("固件回读校验通过", 1);
}

export async function writeFlash106d(
  device: Programmer,
  verifiedBackup: Uint8Array,
  desired: Uint8Array,
  progress: Progress,
): Promise<void> {
  if (verifiedBackup.length !== SPAN_106D || desired.length !== SPAN_106D)
    throw new Error("106D 固件或备份长度错误。");
  const before = new Uint8Array(verifiedBackup);
  const after = new Uint8Array(desired);
  const { sectors } = await validate106dTransition(before, after);
  if (!sectors.length) throw new Error("设备固件与目标一致，无需写入。");
  if (sectors.some((a, i) => !Number.isInteger(a) || a < 0x16a000 || a >= 0x171000 ||
    a % SECTOR !== 0 || (i > 0 && a <= sectors[i - 1])))
    throw new Error("106D 扇区计划无效。");

  let issued = false;
  try {
    await device.run(async (transfer) => {
      const chip = flashChip(transfer, "106d");
      progress("重新识别 FPGA 芯片", 0);
      await chip.identify();
      for (const pass of [0, 1]) {
        const current = await chip.read(0, SPAN_106D, (n) =>
          progress(`第 ${pass + 1} 次核对刷前备份`, (pass + n) * 0.2));
        if (!equal(current, before)) throw new Error("当前设备与备份不一致，请重新读取。");
      }
      await chip.identify();
      await chip.checkWritable();
      for (const [index, address] of sectors.entries()) {
        const label = `擦写并校验第 ${index + 1} / ${sectors.length} 扇区`;
        const report = (n: number) => progress(label, 0.4 + ((index + n) / sectors.length) * 0.35);
        report(0);
        await chip.writeSector106d(
          address, before.subarray(address, address + SECTOR), after.subarray(address, address + SECTOR),
          () => { issued = true; }, report,
        );
      }
      await chip.identify();
      const result = await chip.read(0, SPAN_106D, (n) => progress("回读全部 28 块", 0.75 + n * 0.24));
      if (!equal(result, after)) throw new Error("完整回读校验失败。");
      await chip.identify();
    });
  } catch (error) {
    if (issued) throw new WriteInterrupted(error);
    throw error;
  }
  progress("固件回读校验通过", 1);
}
