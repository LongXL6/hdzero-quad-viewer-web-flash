import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { span } from "./images";
import { SPAN_106D } from "./logo106d";
import {
  applyPlan,
  createPlan,
  openPreview,
  type Plan,
  type Viewer,
} from "./workflow";

const file = (bytes: Uint8Array) => new File([bytes.slice()], "stock.bin");
const silent = () => {};
const blocked = {
  async run(): Promise<never> {
    throw new Error("unexpected USB access");
  },
};
const archive = process.env.HDZERO_106D_FIXTURES;
const original = process.env.HDZERO_V10_BEFORE;
const updated = process.env.HDZERO_V10_AFTER;
const need106d = { skip: archive ? false : "needs the local 106D archive" };
const needV10 = {
  skip:
    original && updated
      ? false
      : "needs the verified V10 before and after images",
};

test("file names and lengths alone cannot select a device", async () => {
  for (const length of [0, span - 1, span, SPAN_106D, SPAN_106D + 1])
    await assert.rejects(openPreview(file(new Uint8Array(length))));
});

test("no write without USB origin, saved backup, consent, byte changes and matching payload", async () => {
  const current = new Uint8Array(span);
  const viewer: Viewer = {
    current,
    hash: "test",
    preview: null,
    version: "V10",
    source: "usb",
    device: blocked,
  };
  const plan: Plan = {
    from: "test",
    desired: current,
    hash: "test",
    preview: null,
    version: "V10",
    changed: 1,
    addresses: [0x140000],
    restoring: false,
  };
  const saved = file(current);
  await assert.rejects(
    applyPlan({ ...viewer, source: "file" }, plan, saved, true, silent),
    /离线/,
  );
  for (const backup of [null, "downloaded"] as const)
    await assert.rejects(applyPlan(viewer, plan, backup, true, silent), /备份/);
  await assert.rejects(applyPlan(viewer, plan, saved, false, silent), /确认/);
  await assert.rejects(
    applyPlan(viewer, { ...plan, changed: 0 }, saved, true, silent),
    /内容相同/,
  );
  await assert.rejects(
    applyPlan(viewer, plan, saved, true, silent),
    /发生变化/,
  );
});

test(
  "106D file previews can reproduce and undo the hardware sample but never program it",
  need106d,
  async () => {
    const before = file(await readFile(join(archive!, "before-28.bin")));
    const after = file(await readFile(join(archive!, "after-28.bin")));
    const source = await openPreview(before);
    const target = await openPreview(after);
    assert.equal(source.version, "106D");
    assert.equal(target.source, "file");
    const plan = await createPlan(source, {
      type: "logo",
      logo: target.preview!,
    });
    assert.deepEqual(plan.desired, target.current);
    assert.equal(plan.changed, 7368);
    assert.equal(plan.addresses.length, 7);
    await assert.rejects(applyPlan(source, plan, before, true, silent), /离线/);
    const reverse = await createPlan(target, { type: "restore", file: before });
    assert.deepEqual(reverse.desired, source.current);
    const noChange = await createPlan(target, {
      type: "logo",
      logo: target.preview!,
    });
    assert.deepEqual(noChange.addresses, []);
    assert.equal(noChange.changed, 0);
    await assert.rejects(
      createPlan(source, { type: "restore", file: file(new Uint8Array(span)) }),
      /28 块/,
    );
    await assert.rejects(
      createPlan(source, {
        type: "logo",
        logo: target.preview!,
        template: after,
      }),
      /模板/,
    );
    const usb: Viewer = { ...source, source: "usb", device: blocked };
    await assert.rejects(
      applyPlan(usb, { ...plan, addresses: [0x140000] }, before, true, silent),
      /范围/,
    );
    await assert.rejects(
      applyPlan(usb, plan, after, true, silent),
      /备份与当前设备/,
    );
    const removed = {
      getFile: async () => {
        throw new DOMException("removed", "NotFoundError");
      },
    } as unknown as FileSystemFileHandle;
    await assert.rejects(
      applyPlan(usb, plan, removed, true, silent),
      /removed/,
    );
    plan.desired[20] ^= 1;
    await assert.rejects(
      applyPlan(usb, plan, before, true, silent),
      /发生变化/,
    );
  },
);

test(
  "V10 before/after comparison stays on the 27-block path and refuses 28-block restores",
  needV10,
  async () => {
    const before = file(await readFile(original!));
    const after = file(await readFile(updated!));
    const source = await openPreview(before);
    const target = await openPreview(after);
    assert.equal(source.version, "V10");
    assert.equal(target.version, "V10");
    assert.equal(target.preview?.records, 3922);
    const plan = await createPlan(source, {
      type: "logo",
      logo: target.preview!,
    });
    assert.deepEqual(plan.desired, target.current);
    assert.deepEqual(plan.addresses, [0x140000]);
    assert.equal(plan.changed, 8195);
    assert.equal(
      (await createPlan(target, { type: "restore", file: before })).hash,
      source.hash,
    );
    await assert.rejects(
      createPlan(source, {
        type: "restore",
        file: file(new Uint8Array(SPAN_106D)),
      }),
      /备份/,
    );
    await assert.rejects(applyPlan(source, plan, before, true, silent), /离线/);
  },
);
