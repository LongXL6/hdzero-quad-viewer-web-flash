import { span } from "./images";
import { SPAN_106D } from "./logo106d";

type SaveWindow = Window & {
  showSaveFilePicker?: (options: {
    suggestedName: string;
  }) => Promise<FileSystemFileHandle>;
};

export async function verifyBackup(file: File, expected: Uint8Array) {
  if (
    ![span, SPAN_106D].includes(expected.length) ||
    file.size !== expected.length
  )
    throw new Error("备份长度不符，请重新保存。");
  const copy = new Uint8Array(await file.arrayBuffer());
  if (
    copy.length !== expected.length ||
    !copy.every((byte, i) => byte === expected[i])
  )
    throw new Error("备份与当前设备的读取结果不一致。");
  return copy;
}

export async function saveBackup(bytes: Uint8Array, hash: string) {
  const suggestedName =
    "QuadViewer-" +
    (bytes.length === SPAN_106D ? "106D-28" : "27") +
    "-" +
    hash.slice(0, 12) +
    "-" +
    Date.now() +
    ".bin";
  const browser = window as SaveWindow;
  if (!browser.showSaveFilePicker) {
    const url = URL.createObjectURL(new Blob([bytes.slice()]));
    const link = document.createElement("a");
    link.href = url;
    link.download = suggestedName;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    return null;
  }
  const handle = await browser.showSaveFilePicker({ suggestedName });
  if ((await handle.getFile()).size)
    throw new Error("请使用新文件名，以免覆盖已有备份。");
  const output = await handle.createWritable();
  try {
    await output.write(bytes.slice());
    await output.close();
  } catch (error) {
    await output.abort().catch(() => {});
    throw error;
  }
  await verifyBackup(await handle.getFile(), bytes);
  return handle;
}
