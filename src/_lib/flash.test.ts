import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { inspectFlash, writeFlash, WriteInterrupted, type Programmer, type Transfer } from "./flash";

const BLOCK = 65_536;
const SPAN = 27 * BLOCK;
const PAGE = 256;
const PAGES = SPAN / PAGE;
const silent = () => {};

// Stand in for the two exact known images only. Never bundle device firmware in tests.
function images(t: TestContext, blocks = [20]) {
  const length = 1_704_559;
  const v5 = new Uint8Array(SPAN).fill(0xff);
  v5.fill(0x52, 0, length);
  const stock = v5.slice();
  for (const block of blocks) {
    stock[block * BLOCK + 5] = 0xf1;
    stock[block * BLOCK + 501] = 0x08;
  }
  const digests = new Map([
    [v5.slice(0, length), "428118e94205ec3a48e8e9421df2cbf745c727e53f845ff69d6b57fc6d973b3c"],
    [stock.slice(0, length), "5655cb5eb362c72d836d5c4c983237246f49c5347e2aa1d36d0ea154a361eed1"],
  ]);
  t.mock.method(crypto.subtle, "digest", async (algorithm: AlgorithmIdentifier, data: BufferSource) => {
    assert.equal(algorithm, "SHA-256");
    const bytes = ArrayBuffer.isView(data)
      ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
      : new Uint8Array(data);
    for (const [fixture, hex] of digests) {
      if (Buffer.compare(bytes, fixture) === 0) return Uint8Array.from(Buffer.from(hex, "hex")).buffer;
    }
    return new Uint8Array(32).buffer;
  });
  return { v5, stock };
}

type Fault = "id" | "short" | "inconsistent" | "protected" | "suspended" | "locked" | "enable"
  | "disconnected" | "notErased" | "stuckWel" | "block" | "final" | "release";

class Chip implements Programmer {
  memory: Uint8Array;
  fault?: Fault;
  opens = 0;
  reads = 0;
  enables = 0;
  erased: number[] = [];
  programmed: number[] = [];
  private enabled = false;
  private busy = false;

  constructor(memory: Uint8Array, fault?: Fault) {
    this.memory = memory.slice();
    this.fault = fault;
  }

  async run<T>(callback: (transfer: Transfer) => Promise<T>) {
    this.opens++;
    const result = await callback(async (bytes) => this.send(bytes));
    if (this.fault === "release") throw new Error("release");
    return result;
  }

  private send(frame: Uint8Array) {
    const [opcode, a, b, c] = frame;
    const address = (a << 16) | (b << 8) | c;
    const reply = new Uint8Array(frame.length);
    if (this.busy) {
      assert.equal(opcode, 0x05);
      this.busy = false;
      return Uint8Array.of(0, 1);
    }
    switch (opcode) {
      case 0x9f: return Uint8Array.of(0, 0xef, 0x40, this.fault === "id" ? 0x17 : 0x18);
      case 0x05: return Uint8Array.of(0, this.enabled ? 2 : this.fault === "protected" ? 4 : 0);
      case 0x35: return Uint8Array.of(0, this.fault === "suspended" ? 0x80 : 0);
      case 0x15: return Uint8Array.of(0, this.fault === "locked" ? 4 : 0);
      case 0x03:
        assert.equal(frame.length, PAGE + 4);
        assert.ok(address + PAGE <= SPAN);
        this.reads++;
        if (this.fault === "short") return reply.subarray(1);
        reply.set(this.memory.subarray(address, address + PAGE), 4);
        if ((this.fault === "inconsistent" && this.reads === 2 * PAGES)
          || (this.fault === "final" && this.programmed.length && address === 0)) reply[4] ^= 1;
        return reply;
      case 0x06:
        assert.equal(frame.length, 1);
        this.enables++;
        this.enabled = this.fault !== "enable";
        return reply;
      case 0xd8:
        assert.ok(this.enabled);
        assert.equal(frame.length, 4);
        assert.equal(address % BLOCK, 0);
        assert.ok(address + BLOCK <= SPAN);
        this.erased.push(address);
        if (this.fault === "disconnected") throw new Error("disconnect");
        if (this.fault !== "notErased") this.memory.fill(0xff, address, address + BLOCK);
        this.enabled = this.fault === "stuckWel";
        this.busy = true;
        return reply;
      case 0x02:
        assert.ok(this.enabled);
        assert.equal(frame.length, PAGE + 4);
        assert.equal(address % PAGE, 0);
        assert.ok(address + PAGE <= SPAN);
        this.programmed.push(address);
        for (let i = 0; i < PAGE; i++) this.memory[address + i] &= frame[4 + i];
        if (this.fault === "block") this.memory[address] ^= 1;
        this.enabled = false;
        return reply;
      default: throw new Error("Unexpected SPI opcode");
    }
  }
}

test("inspection reads only the FPGA span twice and never enables writing", async () => {
  const chip = new Chip(new Uint8Array(SPAN).fill(81));
  assert.deepEqual(await inspectFlash(chip, silent), chip.memory);
  assert.equal(chip.reads, 2 * PAGES);
  assert.equal(chip.enables, 0);
  for (const fault of ["id", "short", "inconsistent"] as const) {
    const broken = new Chip(chip.memory, fault);
    await assert.rejects(inspectFlash(broken, silent), /芯片 ID|长度|两次读取/);
    assert.equal(broken.enables, 0);
  }
});

test("unknown firmware and incorrect sizes never reach the device", async () => {
  const invalid = new Uint8Array(SPAN);
  const chip = new Chip(invalid);
  await assert.rejects(writeFlash(chip, invalid, invalid.subarray(1), silent), /长度/);
  await assert.rejects(writeFlash(chip, invalid, invalid.slice().fill(1), silent));
  assert.equal(chip.opens, 0);
});

test("write snapshots caller buffers and erases only the changed block, with full verification", async (t) => {
  const { v5, stock } = images(t);
  const chip = new Chip(v5);
  const expected = stock.slice();
  const samples: number[] = [];
  const operation = writeFlash(chip, v5, stock, (_, n) => samples.push(n));
  v5.fill(0);
  stock.fill(0);
  await operation;
  assert.deepEqual(chip.memory, expected);
  assert.deepEqual(chip.erased, [20 * BLOCK]);
  assert.deepEqual(chip.programmed, Array.from({ length: 256 }, (_, i) => 20 * BLOCK + i * PAGE));
  assert.equal(chip.enables, 257);
  assert.equal(chip.reads, 2 * PAGES + 2 * BLOCK / PAGE);
  assert.equal(samples.at(-1), 1);
  assert.deepEqual(samples, [...samples].sort((a, b) => a - b));
});

test("stale backup, wrong chip or protection failure never issue an erase", async (t) => {
  const { v5, stock } = images(t);
  const stale = new Chip(v5);
  await assert.rejects(writeFlash(stale, v5, v5, silent), /无需写入/);
  await assert.rejects(writeFlash(stale, v5, stock.slice().fill(0), silent));
  assert.equal(stale.opens, 0);
  stale.memory[SPAN - 1] ^= 1;
  await assert.rejects(writeFlash(stale, v5, stock, silent), /与备份不一致/);
  assert.equal(stale.enables, 0);
  for (const fault of ["id", "short", "protected", "suspended", "locked", "enable"] as const) {
    const chip = new Chip(v5, fault);
    await assert.rejects(writeFlash(chip, v5, stock, silent), /芯片 ID|长度|写保护|写使能/);
    assert.equal(chip.enables, fault === "enable" ? 1 : 0);
    assert.equal(chip.erased.length, 0);
  }
});

test("nonadjacent changes are programmed in order, stopping at the first failed block", async (t) => {
  const { v5, stock } = images(t, [3, 26]);
  const chip = new Chip(v5);
  await writeFlash(chip, v5, stock, silent);
  assert.deepEqual(chip.erased, [3 * BLOCK, 26 * BLOCK]);
  assert.deepEqual(chip.memory, stock);
  const faulty = new Chip(v5, "block");
  await assert.rejects(writeFlash(faulty, v5, stock, silent), /单块回读校验失败/);
  assert.deepEqual(faulty.erased, [3 * BLOCK]);
});

test("a busy timeout after erase prevents programming and locks the session", async (t) => {
  const { v5, stock } = images(t);
  const chip = new Chip(v5);
  let elapsed = 0;
  t.mock.method(performance, "now", () => (elapsed += 31_000));
  await assert.rejects(writeFlash(chip, v5, stock, silent), (error: Error) =>
    error instanceof WriteInterrupted && error.message.includes("超时"));
  assert.deepEqual(chip.erased, [20 * BLOCK]);
  assert.equal(chip.programmed.length, 0);
});

test("any error from first erase through USB release is an interruption, never auto-retried", async (t) => {
  const { v5, stock } = images(t);
  for (const fault of ["disconnected", "notErased", "stuckWel", "block", "final", "release"] as const) {
    const chip = new Chip(v5, fault);
    let progress = 0;
    await assert.rejects(writeFlash(chip, v5, stock, (_, n) => { progress = n; }), WriteInterrupted);
    assert.deepEqual(chip.erased, [20 * BLOCK]);
    assert.equal(chip.programmed.length, ["block", "final", "release"].includes(fault) ? 256 : 0);
    assert.ok(progress < 1);
  }
});
