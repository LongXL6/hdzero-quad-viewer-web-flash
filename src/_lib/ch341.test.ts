import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";

import { requestProgrammer, supportsWebUsb } from "./ch341";

const ch341 = { vendorId: 0x1a86, productId: 0x5512 };
const select = [0xa1, 0x6a, 3, 0x8f, 0xff, 0, 0, 0, 0, 0, 0];
const release = [0xa1, 0x6a, 3, 0xcf, 0xff, 0, 0, 0, 0, 0, 0];
const deselect = [0xab, 0xb7, 0x20];

function fakeUsb(t: TestContext) {
  const events: (string | number[])[] = [];
  const replies: number[][] = [];
  const endpoints = ["in", "out"].map(direction => ({
    endpointNumber: 2, packetSize: 32, direction, type: "bulk",
  }));
  const settings = {
    version: 0x30,
    fault: "",
    filters: [] as (typeof ch341)[],
  };
  const device = {
    ...ch341,
    configuration: { configurationValue: 0, interfaces: [{ interfaceNumber: 0, alternate: { endpoints } }] },
    async open() { events.push("open"); },
    async selectConfiguration(n: number) {
      events.push("configure " + n);
      this.configuration.configurationValue = n;
    },
    async claimInterface(n: number) { events.push("claim " + n); },
    async controlTransferIn(setup: object, length: number) {
      assert.deepEqual(setup, { requestType: "vendor", recipient: "device", request: 0x5f, value: 0, index: 0 });
      assert.equal(length, 8);
      events.push("version");
      return { status: "ok", data: new DataView(Uint8Array.of(settings.version, 0).buffer) };
    },
    async transferIn(endpoint: number, length: number) {
      assert.equal(endpoint, 2);
      events.push("in " + length);
      if (settings.fault === "timeout") return new Promise(() => {});
      return { status: "ok", data: new DataView(Uint8Array.from(replies.shift() ?? []).buffer) };
    },
    async transferOut(endpoint: number, data: Uint8Array) {
      assert.equal(endpoint, 2);
      events.push([...data]);
      if (settings.fault === "release" && data[3] === 0xcf) throw new Error("release failed");
      const short = settings.fault === "select" && data[3] === 0x8f;
      return { status: "ok", bytesWritten: short ? 4 : data.length };
    },
    async releaseInterface(n: number) { events.push("release " + n); },
    async close() { events.push("close"); },
  };
  const usb = Object.assign(new EventTarget(), {
    async requestDevice({ filters }: { filters: (typeof ch341)[] }) {
      settings.filters = filters;
      return device;
    },
  });
  const context = Object.getOwnPropertyDescriptor(globalThis, "isSecureContext");
  const oldUsb = Object.getOwnPropertyDescriptor(navigator, "usb");
  Object.defineProperty(globalThis, "isSecureContext", { value: true, configurable: true });
  Object.defineProperty(navigator, "usb", { value: usb, configurable: true });
  t.after(() => {
    if (context) Object.defineProperty(globalThis, "isSecureContext", context);
    else Reflect.deleteProperty(globalThis, "isSecureContext");
    if (oldUsb) Object.defineProperty(navigator, "usb", oldUsb);
    else Reflect.deleteProperty(navigator, "usb");
  });
  return { events, replies, endpoints, device, settings, usb };
}

test("unplug invalidates the chosen device even before reopening for write", async t => {
  const {usb,device,events} = fakeUsb(t);
  const session = new AbortController();
  const programmer = await requestProgrammer(session);
  usb.dispatchEvent(Object.assign(new Event("disconnect"), {device: {...device}}));
  assert.equal(session.signal.aborted, false);
  usb.dispatchEvent(Object.assign(new Event("disconnect"), {device}));
  await assert.rejects(programmer.run(async () => {}), /重新读取/);
  assert.deepEqual(events, []);
});

test("secure context and exact CH341 identity are mandatory", async t => {
  const { events, device } = fakeUsb(t);
  assert.equal(supportsWebUsb(), true);
  device.productId++;
  await assert.rejects(requestProgrammer(), /请选择/);
  Object.defineProperty(globalThis, "isSecureContext", { value: false });
  assert.equal(supportsWebUsb(), false);
  await assert.rejects(requestProgrammer(), /HTTPS/);
  assert.deepEqual(events, []);
});

test("V10 FPGA route, SPI4 bit order and exact JEDEC exchange, then reopen", async t => {
  const { events, replies, settings } = fakeUsb(t);
  const programmer = await requestProgrammer();
  assert.deepEqual(settings.filters, [ch341]);
  replies.push([0, 0xf7, 0x02, 0x18]);
  const data = await programmer.run(transfer => transfer(Uint8Array.of(0x9f, 0, 0, 0)));
  assert.deepEqual([...data], [0, 0xef, 0x40, 0x18]);
  assert.deepEqual(events, [
    "open", "configure 1", "claim 0", "version", [0xaa, 0x61, 0], select,
    [0xab, 0xb6, 0x7f, 0x20, ...Array(28).fill(0), 0xa8, 0xf9, 0, 0, 0],
    "in 4", deselect, release, "release 0", "close",
  ]);
  await programmer.run(async () => { await assert.rejects(programmer.run(async () => {}), /使用中/); });
  assert.deepEqual(events.slice(-3), [release, "release 0", "close"]);
});

test("260 SPI bytes fit a single CS window with nine short IN packets", async t => {
  const { events, replies } = fakeUsb(t);
  for (let i = 0; i < 8; i++) replies.push(Array(31).fill(0x80));
  replies.push(Array(12).fill(0x40));
  const programmer = await requestProgrammer();
  const data = await programmer.run(transfer => transfer(new Uint8Array(260).fill(0x03)));
  const out = events[6] as number[];
  assert.equal(out.length, 32 + 260 + 9);
  assert.ok(out.slice(32).every((v, i) => v === (i % 32 === 0 ? 0xa8 : 0xc0)));
  assert.deepEqual(events.slice(7, 16), [...Array(8).fill("in 31"), "in 12"]);
  assert.ok(data.every((n, i) => n === (i < 248 ? 1 : 2)));
  assert.deepEqual(events.slice(-4), [deselect, release, "release 0", "close"]);
});

test("CH341A revision 0x20 pads full packets without clocking extra SPI bytes", async t => {
  const { settings, events, replies } = fakeUsb(t);
  settings.version = 0x20;
  replies.push(Array(31).fill(0), [0x80]);
  const programmer = await requestProgrammer();
  const data = await programmer.run(transfer => transfer(new Uint8Array(32).fill(0x01)));
  const frame = events[6] as number[];
  assert.deepEqual(frame.slice(32), [0xa8, ...Array(31).fill(0x80), ...Array(32).fill(0), 0xa8, 0x80]);
  assert.deepEqual(events.slice(7, 9), ["in 31", "in 1"]);
  assert.deepEqual([...data], [...Array(31).fill(0), 1]);
});

test("unsupported endpoints or hardware revisions fail before GPIO changes", async t => {
  const { endpoints, events, settings } = fakeUsb(t);
  const programmer = await requestProgrammer();
  settings.version = 0x25;
  await assert.rejects(programmer.run(async () => {}), /版本/);
  endpoints[1].packetSize = 64;
  await assert.rejects(programmer.run(async () => {}), /接口/);
  assert.ok(events.every(e => typeof e === "string"));
  assert.deepEqual(events.slice(-2), ["release 0", "close"]);
});

test("partial GPIO select still restores route; short SPI reply ends session", async t => {
  const { events, settings } = fakeUsb(t);
  const programmer = await requestProgrammer();
  settings.fault = "select";
  await assert.rejects(programmer.run(async () => {}), /发送不完整/);
  assert.deepEqual(events.slice(-4), [select, release, "release 0", "close"]);
  settings.fault = "";
  await programmer.run(async transfer => {
    await assert.rejects(transfer(Uint8Array.of(5, 0)), /返回数据不完整/);
    await assert.rejects(transfer(Uint8Array.of(6)), /会话已结束/);
  });
  assert.deepEqual(events.slice(-4), [deselect, release, "release 0", "close"]);
});

test("failed release prevents a success result and still closes the device", async t => {
  const { events, settings } = fakeUsb(t);
  const programmer = await requestProgrammer();
  settings.fault = "release";
  await assert.rejects(programmer.run(async () => true), /释放/);
  assert.deepEqual(events.slice(-3), [release, "release 0", "close"]);
});

test("stalled IN times out, releases GPIO and closes without replay", async t => {
  const { events, settings } = fakeUsb(t);
  const programmer = await requestProgrammer();
  settings.fault = "timeout";
  await assert.rejects(programmer.run(async transfer => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const read = transfer(Uint8Array.of(5, 0));
    t.mock.timers.tick(5001);
    await read;
  }), /超时/);
  assert.deepEqual(events.slice(-5), ["in 2", deselect, release, "release 0", "close"]);
});
