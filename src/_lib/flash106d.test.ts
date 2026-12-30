import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { writeFlash106d, WriteInterrupted, type Programmer, type Transfer } from "./flash";
import { crc16 } from "./logo-frames";
import { SPAN_106D as SPAN } from "./logo106d";

const PAGE = 256;
const SECTOR = 4096;
const FIRST = 0x16a000;
const pages = SPAN / PAGE;
const silent = () => {};

// A synthetic all-white test pattern: eight 142-pixel runs per row. Only
// substitute the template digest for an otherwise entirely empty image.
function images(t: TestContext) {
  const image = new Uint8Array(SPAN);
  const start = 0x14da73 + 35 * (1 + 13 * 256);
  function put(bank: number, i: number, value: number) {
    const row = ((i >> 5) & 63) + ((i & 8) << 4) + ((i & 16) << 2);
    const lane = 8 * (i % 8) + (i & 4) + (i >> 11);
    for (const bit of [0, 1]) {
      const pos = lane + 4 * bit;
      if (value & (1 << bit))
        image[start + 35 * (256 * bank + row) + (pos >> 3)] |= 128 >> (pos % 8);
    }
  }
  for (let i = 0; i < 8 * 160; i++) {
    put(0, i, 1);
    for (let j = 0; j < 4; j++) put(1 + (j >> 1), 2 * i + (j & 1), 142 >> (2 * j));
  }
  const view = new DataView(image.buffer);
  for (let p = start; p < start + 35 * 768; p += 35)
    view.setUint16(p + 27, crc16(image, p), true);
  const before = image.slice();
  image[start] ^= 0x80; // Change the first run to black, in one sector.
  view.setUint16(start + 27, crc16(image, start), true);
  t.mock.method(crypto.subtle, "digest", async (algorithm: string, data: Uint8Array) => {
    assert.equal(algorithm, "SHA-256");
    assert.equal(data.length, SPAN);
    if (data.some(Boolean)) return new Uint8Array(32).buffer;
    return Uint8Array.from(Buffer.from(
      "d592df407abf52772825ca57c76ea6006f99dd00ca0476bfc9ef49d76f3b4c67", "hex",
    )).buffer;
  });
  return { before, after: image };
}

type Fault = "id" | "short" | "sr1" | "sr2" | "sr3" | "second" | "staleSector" |
  "enable" | "erase" | "eraseVerify" | "page" | "sector" | "last" | "release";

class Chip106d implements Programmer {
  memory: Uint8Array;
  opened = 0;
  enabled = false;
  enables = 0;
  ids = 0;
  reads: number[] = [];
  erased: number[] = [];
  written: number[] = [];
  fault?: Fault;
  failOnPage?: number;

  constructor(data: Uint8Array, fault?: Fault) {
    this.memory = data.slice();
    this.fault = fault;
  }

  async run<T>(callback: (transfer: Transfer) => Promise<T>) {
    this.opened++;
    const result = await callback(async frame => this.transfer(frame));
    if (this.fault === "release") throw Error("release");
    return result;
  }

  private transfer(frame: Uint8Array) {
    const [op, a, b, c] = frame;
    const addr = (a << 16) | (b << 8) | c;
    const reply = new Uint8Array(frame.length);
    switch (op) {
      case 0x9f:
        this.ids++;
        return Uint8Array.of(0, 0xef, 0x40, this.fault === "id" ? 0x17 : 0x18);
      case 0x05: return Uint8Array.of(0, this.enabled ? 2 : this.fault === "sr1" ? 0x80 : 0);
      case 0x35: return Uint8Array.of(0, this.fault === "sr2" ? 0x40 : 0);
      case 0x15: return Uint8Array.of(0, this.fault === "sr3" ? 4 : 0);
      case 0x03:
        assert.equal(frame.length, PAGE + 4);
        assert.equal(addr % PAGE, 0);
        assert.ok(addr + PAGE <= SPAN);
        this.reads.push(addr);
        reply.set(this.memory.subarray(addr, addr + PAGE), 4);
        if (this.fault === "short") return reply.slice(1);
        if ((this.fault === "second" && this.reads.length === 2 * pages) ||
            (this.fault === "staleSector" && this.reads.length === 2 * pages + 1) ||
            (this.fault === "sector" && this.written.length === 16 && addr === FIRST) ||
            (this.fault === "last" && this.written.length && addr === SPAN - PAGE))
          reply[259] ^= 1;
        break;
      case 0x06:
        assert.equal(frame.length, 1);
        assert.equal(this.enabled, false);
        this.enables++;
        this.enabled = this.fault !== "enable";
        break;
      case 0x20:
      case 0x02: {
        assert.ok(this.enabled);
        this.enabled = false;
        const size = op === 0x20 ? SECTOR : PAGE;
        assert.equal(addr % size, 0);
        assert.ok(addr >= FIRST && addr + size <= 0x171000);
        if (op === 0x20) {
          assert.equal(frame.length, 4);
          this.erased.push(addr);
          if (this.fault === "erase") throw Error("disconnect");
          if (this.fault !== "eraseVerify") this.memory.fill(255, addr, addr + SECTOR);
        } else {
          assert.equal(frame.length, PAGE + 4);
          this.written.push(addr);
          for (let i = 0; i < PAGE; i++) this.memory[addr + i] &= frame[i + 4];
          if (this.fault === "page" || this.written.length === this.failOnPage)
            this.memory[addr] ^= 1;
        }
        break;
      }
      default: throw Error("Unexpected opcode " + op);
    }
    return reply;
  }
}

test("106d rejects wrong lengths, unknown firmware, corrupted CRC and no-op before opening USB", async t => {
  const { before, after } = images(t);
  const chip = new Chip106d(before);
  await assert.rejects(writeFlash106d(chip, before.slice(65536), after, silent), /长度/);
  await assert.rejects(writeFlash106d(chip, before, after.slice(65536), silent), /长度/);
  await assert.rejects(writeFlash106d(chip, before, before, silent), /无需写入/);
  const bad = after.slice();
  bad[SPAN - 1] ^= 1;
  await assert.rejects(writeFlash106d(chip, before, bad, silent), /模板/);
  after[0x14da73 + 35 * (1 + 13 * 256)] ^= 1;
  await assert.rejects(writeFlash106d(chip, before, after, silent), /CRC/);
  assert.equal(chip.opened, 0);
});

test("106d snapshots buffers, rechecks sector before erase, verifies each page and the whole image", async t => {
  const { before, after } = images(t);
  const desired = after.slice();
  const chip = new Chip106d(before);
  const progress: number[] = [];
  const op = writeFlash106d(chip, before, after, (_, n) => progress.push(n));
  before.fill(0);
  after.fill(0);
  await op;
  const full = Array.from({ length: pages }, (_, i) => i * PAGE);
  const sector = Array.from({ length: 16 }, (_, i) => FIRST + i * PAGE);
  assert.deepEqual(chip.erased, [FIRST]);
  assert.deepEqual(chip.written, sector);
  assert.deepEqual(chip.reads, [...full, ...full, ...sector, ...sector, ...sector, ...sector, ...full]);
  assert.equal(chip.ids, 4);
  assert.equal(chip.enables, 17);
  assert.deepEqual(chip.memory, desired);
  assert.deepEqual(progress, [...progress].sort((a, b) => a - b));
  assert.equal(progress.at(-1), 1);
});

test("106d refuses stale reads, wrong chip and protected status before any write enable", async t => {
  const { before, after } = images(t);
  for (const fault of ["id", "short", "sr1", "sr2", "sr3", "second", "staleSector"] as const) {
    const chip = new Chip106d(before, fault);
    await assert.rejects(writeFlash106d(chip, before, after, silent), /芯片 ID|长度|写保护|不一致/);
    assert.equal(chip.enables, 0);
  }
});

test("106d halts without retry from WREN to USB release, including bad page and late sector reads", async t => {
  const { before, after } = images(t);
  const cases = { enable: 0, erase: 0, eraseVerify: 0, page: 1, sector: 16, last: 16, release: 16 };
  for (const [fault, count] of Object.entries(cases)) {
    const chip = new Chip106d(before, fault as Fault);
    let progress = 0;
    await assert.rejects(writeFlash106d(chip, before, after, (_, n) => { progress = n; }), WriteInterrupted);
    assert.equal(chip.opened, 1);
    assert.equal(chip.erased.length, fault === "enable" ? 0 : 1);
    assert.equal(chip.written.length, count);
    assert.ok(progress < 1);
  }
});

const archive = process.env.HDZERO_106D_FIXTURES;
const recorded = {
  skip: archive ? false : "set HDZERO_106D_FIXTURES to the local 28-block archive",
};
async function recordedImages() {
  if (!archive) throw Error("missing offline fixtures");
  const original = new Uint8Array(await readFile(join(archive, "before-28.bin")));
  const dragonfly = new Uint8Array(await readFile(join(archive, "after-28.bin")));
  return { original, dragonfly };
}

test("106d replays the seven recorded sectors in both directions", recorded, async () => {
  const { original, dragonfly } = await recordedImages();
  for (const [from, to] of [[original, dragonfly], [dragonfly, original]]) {
    const chip = new Chip106d(from);
    await writeFlash106d(chip, from, to, silent);
    assert.deepEqual(chip.erased, Array.from({ length: 7 }, (_, i) => FIRST + SECTOR * i));
    assert.deepEqual(chip.written, Array.from({ length: 112 }, (_, i) => FIRST + PAGE * i));
    assert.deepEqual(chip.memory, to);
  }
});

test("106d stops in each of seven sectors before touching any later page or sector", recorded, async () => {
  const { original, dragonfly } = await recordedImages();
  for (let index = 0; index < 7; index++) {
    const chip = new Chip106d(original);
    chip.failOnPage = index * 16 + 9;
    await assert.rejects(writeFlash106d(chip, original, dragonfly, silent),
      (error: Error) => error instanceof WriteInterrupted && error.message.includes("单页回读"));
    assert.equal(chip.erased.length, index + 1);
    assert.equal(chip.written.length, chip.failOnPage);
    const next = FIRST + SECTOR * (index + 1);
    assert.deepEqual(chip.memory.subarray(next), original.subarray(next));
  }
});
