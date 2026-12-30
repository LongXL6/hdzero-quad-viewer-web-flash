import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { verifyBackup } from "./backup";
import {
  inspectFlash,
  writeFlash,
  type Programmer,
  type Transfer,
} from "./flash";
import { identify, planRestore, span } from "./images";
import { LOGO_HEIGHT, LOGO_WIDTH } from "./logo";
import { crc16 } from "./logo-frames";
import { decode106d, encode106d, patch106d, SPAN_106D } from "./logo106d";
import { inspect106d, read106dBackup, rehearse106d } from "./preflight106d";

const pixels = LOGO_HEIGHT * LOGO_WIDTH;
const file = (data: Uint8Array) => new File([data.slice()], "backup.bin");

test("106d uses its own native white runs and never splits 183 into 182 + 1", () => {
  const input = new Uint8ClampedArray(pixels * 4);
  assert.throws(() => encode106d(input), /不可见|消失/);
  input.fill(255, 0, 183 * 4);
  const logo = encode106d(input);
  assert.deepEqual([...logo.words.slice(0, 3)], [181 * 4 + 1, 9, 182 * 4]);
  assert.equal(logo.words[logo.records], 0);
  assert.equal(logo.rgba[4 * 182], 255);
  assert.equal(logo.rgba[4 * 183], 0);
  assert.ok(logo.words.every((word) => !(word & 2)));
  assert.equal(encode106d(input.fill(255)).records, 7 * LOGO_HEIGHT);
});

test("106d uses its full run capacity even if the V10 encoder would overflow", () => {
  const input = new Uint8ClampedArray(pixels * 4).fill(255);
  for (let y = 0; y < LOGO_HEIGHT; y++) {
    for (let x = 140; x < LOGO_WIDTH; x += 142)
      input.fill(0, 4 * (y * LOGO_WIDTH + x), 4 * (y * LOGO_WIDTH + x + 2));
  }
  const encoded = encode106d(input);
  assert.equal(encoded.records, 16 * LOGO_HEIGHT);
  assert.equal(encoded.words[0], 140 * 4 + 1);
  assert.equal(encoded.words[1], 2 * 4);
});

test("106d backup checks include the final byte and reject unknown 16 MiB tails", async () => {
  const image = new Uint8Array(SPAN_106D);
  const saved = file(image);
  assert.deepEqual(await verifyBackup(saved, image), image);
  image[SPAN_106D - 1]++;
  await assert.rejects(verifyBackup(saved, image), /不一致/);
  await assert.rejects(verifyBackup(saved, image.slice(0, span)), /长度/);
  await assert.rejects(read106dBackup(file(image.slice(0, span))), /28 块/);
  await assert.rejects(
    read106dBackup(file(new Uint8Array(16 << 20))),
    /未知数据/,
  );
  await assert.rejects(read106dBackup(saved), /固件模板/);
});

test("neither a 106d source nor a 106d target can open the legacy writer", async () => {
  const image = new Uint8Array(SPAN_106D);
  const legacy = image.slice(0, span);
  let opens = 0;
  const blocked: Programmer = {
    async run() {
      opens++;
      throw Error("opened");
    },
  };
  for (const [from, to] of [
    [image, image],
    [image, legacy],
    [legacy, image],
  ]) {
    await assert.rejects(
      writeFlash(blocked, from, to, () => {}),
      /长度/,
    );
    await assert.rejects(planRestore(from, to));
  }
  assert.equal(opens, 0);
});

// Only use the user's local archived images when explicitly supplied. No
// proprietary bytes in the repository, no USB calls and no firmware downloads.
const archive = process.env.HDZERO_106D_FIXTURES;
const recorded = {
  skip: archive
    ? false
    : "set HDZERO_106D_FIXTURES to the local 28-block archive",
};
async function sample(name: "before" | "after") {
  if (!archive) throw Error("missing offline fixtures");
  return new Uint8Array(await readFile(join(archive, name + "-28.bin")));
}

test(
  "recorded Dragonfly round trip reproduces every sector and byte",
  recorded,
  async () => {
    const before = await sample("before");
    const after = await sample("after");
    const full = new Uint8Array(16 << 20).fill(255);
    full.set(before);
    const start = await read106dBackup(file(full));
    const end = await read106dBackup(file(after));
    assert.equal(
      start.hash,
      "c966234bdd2323237442be7c2883dec3879120b09613db00bd128ff3829f18e6",
    );
    assert.equal(
      end.hash,
      "98eed037851542a3e18b3b3ed8771865b0a4f931ddfc469be8a0d611b1090071",
    );
    assert.equal(start.preview.records, 2849);
    const logo = encode106d(end.preview.rgba);
    assert.equal(logo.records, 4063);
    assert.deepEqual(await patch106d(before, logo), after);
    assert.deepEqual(await rehearse106d(start, logo), {
      hash: end.hash,
      sectors: Array.from({ length: 7 }, (_, i) => 0x16a000 + 4096 * i),
      changed: 7368,
    });
    assert.deepEqual(await rehearse106d(end, logo), {
      hash: end.hash,
      sectors: [],
      changed: 0,
    });
    assert.deepEqual(before, start.current);
    await assert.rejects(identify(before.subarray(0, span)));
    start.current[0] ^= 1;
    await assert.rejects(rehearse106d(start, logo), /数据已变化/);
    logo.rgba[0] ^= 1;
    await assert.rejects(patch106d(before, logo), /预览/);
  },
);

test(
  "106d rejects corrupt frames, shared bits with a valid CRC and bad padding",
  recorded,
  async () => {
    const image = await sample("before");
    const frame = 0x14da73 + 35 * (1 + 13 * 256);
    const corrupt = image.slice();
    corrupt[frame] ^= 1;
    await assert.rejects(decode106d(corrupt), /CRC/);
    const crc = crc16(corrupt, frame);
    corrupt[frame + 27] = crc & 255;
    corrupt[frame + 28] = crc >> 8;
    await assert.rejects(decode106d(corrupt), /模板/);
    image[image.length - 1] ^= 1;
    await assert.rejects(inspect106d(image, "usb"), /模板/);
  },
);

test(
  "106d SPI simulation reads all 28 blocks twice, refuses a stale last byte and never enables writes",
  recorded,
  async () => {
    const memory = await sample("after");
    for (const mismatch of [false, true]) {
      let position = 0;
      const device: Programmer = {
        async run<T>(callback: (transfer: Transfer) => Promise<T>) {
          return callback(async (frame) => {
            if (frame[0] === 0x9f) return Uint8Array.of(0, 0xef, 0x40, 0x18);
            if (frame[0] === 0x05) return Uint8Array.of(0, 0);
            assert.equal(frame[0], 3);
            const addr = (frame[1] << 16) | (frame[2] << 8) | frame[3];
            assert.equal(addr, position % SPAN_106D);
            const result = new Uint8Array(260);
            result.set(memory.subarray(addr, addr + 256), 4);
            position += 256;
            if (mismatch && position === 2 * SPAN_106D) result[259] ^= 1;
            return result;
          });
        },
      };
      const action = inspectFlash(device, () => {});
      if (mismatch) await assert.rejects(action, /两次读取不一致/);
      else assert.deepEqual(await action, memory);
      assert.equal(position, 2 * SPAN_106D);
    }
  },
);
