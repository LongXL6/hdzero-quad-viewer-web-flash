import assert from "node:assert/strict";
import test from "node:test";
import { verifyBackup } from "./backup";
import {
  identify,
  loadFirmware,
  span,
  validateTransition,
  planRestore,
} from "./images";
import { inspectFile } from "./input";

test("verify the bytes from the saved file, including the last byte of the reserved area", async () => {
  const expected = new Uint8Array(span).fill(0x5a);
  const file = new File([expected], "backup.bin");
  const copy = await verifyBackup(file, expected);
  assert.notEqual(copy, expected);
  assert.deepEqual(copy, expected);
  expected[span - 1] ^= 1;
  await assert.rejects(verifyBackup(file, expected), /不一致/);
  await assert.rejects(
    verifyBackup(new File([expected.subarray(1)], "short.bin"), expected),
    /长度/,
  );
  await assert.rejects(
    loadFirmware(new File([expected, expected], "large.bin")),
    /备份/,
  );
});

test("unrecognized images cannot be installed or restored, even with approved size and name", async () => {
  const blank = new Uint8Array(span).fill(255);
  const fakeStock = new File([blank.slice(0, 1704559)], "stock.bin");
  await assert.rejects(identify(blank));
  await assert.rejects(validateTransition(blank, blank));
  await assert.rejects(planRestore(blank, await loadFirmware(fakeStock)));
});

test("recognize factory padding only through the last page, never write V9", async (t) => {
  const stockSize = 1704559;
  const v9Size = 1705578;
  const stock = new Uint8Array(span).fill(255);
  stock.fill(0, 0, stockSize);
  const v9 = new Uint8Array(span).fill(255);
  v9.fill(1, 0, v9Size);
  t.mock.method(crypto.subtle, "digest", async (_: unknown, b: Uint8Array) => {
    const hash =
      b.length === stockSize && b[0] === 0
        ? "5655cb5eb362c72d836d5c4c983237246f49c5347e2aa1d36d0ea154a361eed1"
        : b.length === v9Size && b[0] === 1
          ? "35d2bf13b2a58c945f633fe8a5fd06b2a4b8d89b15f1ad1b8c679abae012850d"
          : "";
    return Uint8Array.from(Buffer.from(hash, "hex")).buffer;
  });
  await validateTransition(v9, stock);
  await assert.rejects(validateTransition(stock, v9), /V9/);
  const zeroPad = stock
    .slice()
    .fill(0, stockSize, Math.ceil(stockSize / 256) * 256);
  assert.equal((await identify(zeroPad)).pad, 0);
  await assert.rejects(validateTransition(stock, zeroPad), /填充/);
  assert.deepEqual(
    await planRestore(zeroPad, stock.slice(0, stockSize)),
    zeroPad,
  );
  zeroPad[span - 1] = 0;
  await assert.rejects(identify(zeroPad), /未知数据/);
  stock[stockSize + 1] = 0;
  await assert.rejects(identify(stock), /未知数据/);
});

test("static image container, dimensions, CRC and MIME are checked before native decode", () => {
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  );
  assert.deepEqual(inspectFile(png), {
    mime: "image/png",
    width: 1,
    height: 1,
  });
  assert.throws(() => inspectFile(png, "image/jpeg"), /不符/);
  assert.throws(() => inspectFile(Buffer.from("<svg/>")), /PNG/);
  png[40] ^= 1;
  assert.throws(() => inspectFile(png), /损坏/);
  png.writeUInt32BE(9000, 16);
  assert.throws(() => inspectFile(png), /8192/);
});
