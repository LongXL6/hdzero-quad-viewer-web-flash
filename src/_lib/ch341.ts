import type { Programmer, Transfer } from "./flash";

// WebUSB is not part of TypeScript's standard DOM declarations. Keep the subset
// used by the programmer private to this module.
type Identity = { vendorId: number; productId: number };
type Input = { status: string; data?: DataView };
type Endpoint = { endpointNumber: number; type: string; direction: string; packetSize: number };
type Device = Identity & {
  configuration: {
    configurationValue: number;
    interfaces: { interfaceNumber: number; alternate: { endpoints: Endpoint[] } }[];
  } | null;
  open(): Promise<void>;
  selectConfiguration(configuration: number): Promise<void>;
  claimInterface(index: number): Promise<void>;
  controlTransferIn(
    setup: { requestType: "vendor"; recipient: "device"; request: number; value: number; index: number },
    length: number,
  ): Promise<Input>;
  transferIn(endpoint: number, length: number): Promise<Input>;
  transferOut(endpoint: number, data: Uint8Array): Promise<{ status: string; bytesWritten: number }>;
  releaseInterface(index: number): Promise<void>;
  close(): Promise<void>;
};
type WebUsb = EventTarget & { requestDevice(options: { filters: Identity[] }): Promise<Device> };

const CH341 = { vendorId: 0x1a86, productId: 0x5512 };
const active = new WeakSet<Device>();
const packet = 32;
const payload = packet - 1;
const reverse = Uint8Array.from({ length: 256 }, (_, value) => {
  let reversed = 0;
  for (let i = 0; i < 8; i++) reversed = (reversed << 1) | ((value >> i) & 1);
  return reversed;
});

function webUsb() {
  if (typeof navigator === "undefined" || !globalThis.isSecureContext) return;
  return (navigator as Navigator & { usb?: WebUsb }).usb;
}

export function supportsWebUsb(): boolean {
  return typeof webUsb()?.requestDevice === "function";
}

async function bounded<T>(operation: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("USB 通信超时，请保持供电。")), 5000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function send(device: Device, data: Uint8Array) {
  const out = await device.transferOut(2, data);
  if (out.status !== "ok" || out.bytesWritten !== data.length) {
    throw new Error("CH341 发送不完整，操作已停止。");
  }
}

async function revision(device: Device) {
  const endpoints = device.configuration?.interfaces.find(i => i.interfaceNumber === 0)?.alternate.endpoints;
  if (!["in", "out"].every(direction => endpoints?.some(e =>
    e.direction === direction && e.type === "bulk" && e.endpointNumber === 2 && e.packetSize === packet,
  ))) throw new Error("CH341 USB 接口不匹配，未选择 FPGA。");

  const { status, data } = await bounded(device.controlTransferIn({
    requestType: "vendor", recipient: "device", request: 0x5f, value: 0, index: 0,
  }, 8));
  if (status !== "ok" || !data || data.byteLength < 2) throw new Error("读取 CH341 版本失败。");
  const version = data.getUint8(0);
  // Same SPI4 revision exclusions as the V10 CH341 driver.
  if (version < 0x20 || (version >= 0x25 && version < 0x30) || version === 0xff) {
    throw new Error("CH341 版本不支持 SPI4，未选择 FPGA。");
  }
  return version;
}

function route(fpga: boolean) {
  // V10 CH341SetOutput(3, 0xff00, 0x8f00/0xcf00) touches the high GPIO
  // bank. These board selector pins are distinct from D0 (SPI chip select).
  return Uint8Array.of(0xa1, 0x6a, 3, fpga ? 0x8f : 0xcf, 0xff, 0, 0, 0, 0, 0, 0);
}

async function exchange(device: Device, version: number, bytes: Uint8Array) {
  // Follow the V10 SPI4 command sequence. Like flashrom's CH341A driver,
  // send a single OUT and queue a separate IN for each short reply packet.
  const count = Math.ceil(bytes.length / payload);
  // Revision 0x20 needs a blank packet after each full SPI packet.
  const padding = version === 0x20 ? Math.floor(bytes.length / payload) * packet : 0;
  const frame = new Uint8Array(packet + bytes.length + count + padding);
  frame.set([0xab, 0xb6, 0x7f, 0x20]); // D0 low, D0–D5 outputs
  const result = new Uint8Array(bytes.length);
  let pos = packet;
  for (let i = 0; i < bytes.length; i++) {
    if (i % payload === 0) frame[pos++] = 0xa8;
    frame[pos++] = reverse[bytes[i]];
    if (version === 0x20 && (i + 1) % payload === 0) pos += packet;
  }
  try {
    const out = send(device, frame);
    const reads = Array.from({ length: count }, async (_, index) => {
      const offset = index * payload;
      const length = Math.min(payload, bytes.length - offset);
      const { status, data } = await device.transferIn(2, length);
      if (status !== "ok" || data?.byteLength !== length) throw new Error("CH341 返回数据不完整。");
      for (let i = 0; i < length; i++) result[offset + i] = reverse[data.getUint8(i)];
    });
    await bounded(Promise.all([out, ...reads]));
    return result;
  } finally {
    await bounded(send(device, Uint8Array.of(0xab, 0xb7, 0x20))); // D0 high
  }
}

async function release(device: Device, selected: boolean, claimed: boolean) {
  // WebUSB has no per-request cancellation. Always attempt close, including
  // after timeouts, to cancel queued transfers before another session.
  const steps = [];
  if (selected) steps.push(() => send(device, route(false)));
  if (claimed) steps.push(() => device.releaseInterface(0));
  steps.push(() => device.close());
  let failed = false;
  for (const step of steps) {
    try {
      await bounded(step());
    } catch {
      failed = true;
    }
  }
  if (failed) throw new Error("释放 CH341 或 FPGA 失败，请保持设备供电并检查 USB 连接。");
}

async function run<T>(device: Device, callback: (transfer: Transfer) => Promise<T>) {
  if (active.has(device)) throw new Error("CH341 正在使用中。");
  active.add(device);
  let claimed = false;
  let selected = false;
  let usable = false;
  let pending: Promise<Uint8Array> | undefined;
  try {
    await bounded(device.open());
    if (device.configuration?.configurationValue !== 1) await bounded(device.selectConfiguration(1));
    await bounded(device.claimInterface(0));
    claimed = true;
    const version = await revision(device);
    // CH341SetStream(0x81): single SPI pair, MSB first via software bit reversal.
    await bounded(send(device, Uint8Array.of(0xaa, 0x61, 0)));
    selected = true; // Even a short OUT may have changed GPIO.
    await bounded(send(device, route(true)));
    await new Promise(resolve => setTimeout(resolve, 100));
    usable = true;
    return await callback(async bytes => {
      if (!usable || pending) throw new Error("CH341 会话已结束或传输尚未完成。");
      if (!bytes.length || bytes.length > 260) throw new Error("SPI 指令长度不符合要求。");
      pending = exchange(device, version, bytes);
      try {
        return await pending;
      } catch (error) {
        usable = false;
        throw error;
      } finally {
        pending = undefined;
      }
    });
  } catch (error) {
    if (error instanceof DOMException) {
      throw new Error("USB 通信失败，请检查设备是否被占用及浏览器是否可访问驱动。", { cause: error });
    }
    throw error;
  } finally {
    usable = false;
    if (pending) await pending.catch(() => {});
    try {
      await release(device, selected, claimed);
    } finally {
      active.delete(device);
    }
  }
}

export async function requestProgrammer(session?: AbortController): Promise<Programmer> {
  const usb = webUsb();
  if (!usb?.requestDevice) throw new Error("请在 Chrome 或 Edge 中通过 HTTPS 或 localhost 打开。");
  const device = await usb.requestDevice({ filters: [CH341] });
  if (device.vendorId !== CH341.vendorId || device.productId !== CH341.productId) {
    throw new Error("请选择 Quad Viewer 的 CH341 USB 设备。");
  }
  // A different box can have the exact same factory bytes. Invalidate the
  // selection across unplug/replug even between our two exclusive USB runs.
  if (session) {
    usb.addEventListener("disconnect", event => {
      if ((event as Event & { device: Device }).device === device) session.abort();
    }, { signal: session.signal });
  }
  function requireConnected() {
    if (session?.signal.aborted) throw new Error("设备连接已失效，请重新读取。");
  }
  return {
    async run(callback) {
      requireConnected();
      return run(device, transfer => callback(async bytes => {
        requireConnected();
        return transfer(bytes);
      }));
    },
  };
}
