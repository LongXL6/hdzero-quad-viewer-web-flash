import { verifyBackup } from "./backup";
import {
  inspectFlash,
  writeFlash,
  writeFlash106d,
  type Programmer,
  type Progress,
} from "./flash";
import {
  changedBlocks,
  digest,
  identify,
  loadFirmware,
  planLogo,
  planRestore,
  span,
  type Version,
} from "./images";
import { decodeV10, type EncodedLogo } from "./logo";
import { decode106d, patch106d, SPAN_106D } from "./logo106d";
import {
  inspect106d,
  read106dBackup,
  validate106dTransition,
} from "./preflight106d";

export type Model = Version | "106D";
type Image = {
  current: Uint8Array;
  hash: string;
  version: Model;
  preview: EncodedLogo | null;
};
export type Viewer = Image &
  ({ source: "usb"; device: Programmer } | { source: "file" });
export type Plan = {
  from: string;
  desired: Uint8Array;
  hash: string;
  version: Model;
  preview: EncodedLogo | null;
  restoring: boolean;
  addresses: number[];
  changed: number;
};
export type Backup = FileSystemFileHandle | File | "downloaded" | null;
export type Intent =
  | { type: "logo"; logo: EncodedLogo; template?: File }
  | { type: "restore"; file: File };

async function legacyImage(current: Uint8Array): Promise<Image> {
  const { version } = await identify(current);
  return {
    current,
    hash: await digest(current),
    version,
    preview: version === "V10" ? await decodeV10(current) : null,
  };
}

export async function connectViewer(
  device: Programmer,
  progress: Progress,
): Promise<Viewer> {
  const current = await inspectFlash(device, progress);
  if (current.length === SPAN_106D) {
    const checked = await inspect106d(current, "usb");
    return { ...checked, version: "106D", source: "usb", device };
  }
  return { ...(await legacyImage(current)), source: "usb", device };
}

// Offline images cannot be converted to USB sessions. A fresh double read
// and a verified backup are required even if the before hashes are equal.
export async function openPreview(file: File): Promise<Viewer> {
  if (file.size === span) {
    return {
      ...(await legacyImage(new Uint8Array(await file.arrayBuffer()))),
      source: "file",
    };
  }
  if (file.size !== SPAN_106D && file.size !== 16 * 1024 * 1024)
    throw new Error(
      "请选择网页保存的 27 或 28 块备份，或 106D 的 16 MiB FPGA 备份。",
    );
  return { ...(await read106dBackup(file)), version: "106D", source: "file" };
}

export async function createPlan(
  viewer: Viewer,
  intent: Intent,
): Promise<Plan> {
  const before = new Uint8Array(viewer.current);
  const restoring = intent.type === "restore";
  if ((await digest(before)) !== viewer.hash)
    throw new Error("源数据已变化，请重新读取。");
  if (viewer.version === "106D") {
    if (!restoring && intent.template)
      throw new Error("106D 不使用 V10 模板。");
    const desired = restoring
      ? (await read106dBackup(intent.file)).current
      : await patch106d(before, intent.logo);
    const { sectors, changed } = await validate106dTransition(before, desired);
    return {
      from: viewer.hash,
      desired,
      hash: await digest(desired),
      version: "106D",
      preview: await decode106d(desired),
      restoring,
      addresses: sectors,
      changed,
    };
  }
  const desired = restoring
    ? await planRestore(before, await loadFirmware(intent.file))
    : await planLogo(
        before,
        intent.logo,
        intent.template ? await loadFirmware(intent.template) : undefined,
      );
  const { hash, version, preview } = await legacyImage(desired);
  let changed = 0;
  for (let i = 0; i < before.length; i++)
    if (before[i] !== desired[i]) changed++;
  return {
    from: viewer.hash,
    desired,
    hash,
    version,
    preview,
    restoring,
    addresses: changedBlocks(before, desired),
    changed,
  };
}

export async function applyPlan(
  viewer: Viewer,
  plan: Plan,
  backup: Backup,
  confirmed: boolean,
  progress: Progress,
) {
  if (viewer.source !== "usb") throw new Error("离线预览不能写入设备。");
  if (!confirmed || !backup || backup === "downloaded")
    throw new Error("请先校验备份并确认写入。");
  if (!plan.addresses.length || !plan.changed)
    throw new Error("内容相同，无需写入。");
  const before = new Uint8Array(viewer.current);
  const after = new Uint8Array(plan.desired);
  const is106d = viewer.version === "106D";
  if (
    is106d !== (plan.version === "106D") ||
    plan.from !== viewer.hash ||
    (await digest(before)) !== viewer.hash ||
    (await digest(after)) !== plan.hash
  )
    throw new Error("设备或目标发生变化，请重新检查。");
  const scope = is106d
    ? (await validate106dTransition(before, after)).sectors
    : changedBlocks(before, after);
  if (
    scope.length !== plan.addresses.length ||
    scope.some((address, i) => address !== plan.addresses[i])
  )
    throw new Error("写入范围发生变化，请重新检查。");
  const saved = backup instanceof File ? backup : await backup.getFile();
  await verifyBackup(saved, before);
  // Both writers independently revalidate the template, scope and live bytes.
  if (is106d) await writeFlash106d(viewer.device, before, after, progress);
  else await writeFlash(viewer.device, before, after, progress);
}
