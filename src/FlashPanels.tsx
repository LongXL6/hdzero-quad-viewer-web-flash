import { useEffect, useRef } from "react";
import {
  ArrowRight,
  Cable,
  Check,
  Download,
  FileUp,
  Power,
  Usb,
  X,
} from "lucide-react";
import { Screen } from "./LogoEditor";
import { saveBackup, verifyBackup } from "./_lib/backup";
import type { Backup, Model, Plan, Viewer } from "./_lib/workflow";

export const primary =
  "chamfer-button-bg flex w-full min-h-[52px] items-center justify-center gap-2 px-4 py-2 text-base font-bold text-band-ink disabled:cursor-not-allowed";
export const small =
  "inline-flex min-h-11 items-center gap-2 text-sm font-semibold text-live-ink hover:underline";
export const note = "text-sm leading-6 text-muted";
export const label = (v: Model) => (v === "stock" ? "原厂" : v);
export const unit = (v: Model) => (v === "106D" ? "扇区" : "块");
export const size = (v: Model) => (v === "106D" ? 4 : 64);

export function GuideModal({ onClose }: { onClose: () => void }) {
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") onClose();
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  return (
    <div
      className="fixed inset-0 z-50 grid place-items-center bg-bg/85 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="guide-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="max-h-[88dvh] w-full max-w-2xl overflow-y-auto border-t-4 border-live bg-panel p-5 sm:p-6">
        <div className="flex items-center justify-between gap-4 border-b border-hair pb-3">
          <h2 id="guide-title" className="text-xl font-bold">
            使用说明
          </h2>
          <button
            type="button"
            aria-label="关闭使用说明"
            onClick={onClose}
            className="inline-flex min-h-11 min-w-11 items-center justify-center text-muted hover:text-ink"
          >
            <X size={20} />
          </button>
        </div>

        <div className="mt-5 grid gap-6 text-sm leading-6">
          <section className="grid gap-2">
            <h3 className="font-bold text-ink">1. 连线准备</h3>
            <p className={note}>
              给大飞手<strong className="text-ink">独立供电</strong>
              ，再用可传数据的 USB-C 线直连电脑，使用桌面版 Chrome 或 Edge。弹窗中选中{" "}
              <span className="font-mono text-ink">USB UART-LPT</span>{" "}
              即可只读识别设备版本（V10 绿款或 106D 白款）。
            </p>
            <p className="text-xs text-muted">
              Windows 若提示无法访问设备，先关闭占用 CH341 的其他软件；必要时使用
              Zadig 将设备切换为 WinUSB 驱动。
            </p>
          </section>

          <section className="grid gap-3">
            <h3 className="font-bold text-ink">
              2. 为什么只有中间一条能放图？（有效显示区）
            </h3>
            <div className="relative aspect-video w-full border border-hair bg-black">
              <div
                className="absolute flex items-center justify-center border border-dashed border-live-ink bg-zone/50"
                style={{
                  left: "5.625%",
                  top: "38.89%",
                  width: "88.75%",
                  height: "22.22%",
                }}
              >
                <span className="font-mono text-xs font-semibold text-ink">
                  有效显示区 · 1136 × 160
                </span>
              </div>
              <span className="absolute inset-x-0 top-3 text-center text-xs text-muted">
                上下区域为硬件固定黑底，不显示图片
              </span>
              <span className="absolute inset-x-0 bottom-3 text-center text-xs text-muted">
                虚线框外超出部分开机不会显示
              </span>
            </div>
            <p className={note}>
              Quad Viewer 开机是 16:9 黑屏，FPGA 芯片在正中间预留了{" "}
              <span className="font-mono text-ink">1136 × 160</span>{" "}
              的横幅显示区。开源版支持 V10 绿色调色板（多阶绿 / 纯色绿）与 106D
              白色前景；若提示细节太密会丢笔画，稍微拉小尺寸或切换纯色即可。
            </p>
          </section>

          <section className="grid gap-2">
            <h3 className="font-bold text-ink">3. 刷写与还原</h3>
            <p className={note}>
              连接并双读识别 → 保存并核对原始备份 → 拖图调位置并整屏对比新旧画面 →
              确认刷写并等待全量回读校验通过。拔线断电重新上电即可看到新开机图，还原时用「从备份恢复」选回原始{" "}
              <span className="font-mono text-ink">.bin</span> 备份即可。
            </p>
          </section>

          <section className="border-l-2 border-ink pl-3 text-xs leading-5 text-muted">
            <p className="font-bold text-ink">安全与免责提示</p>
            <p className="mt-1">
              刷写过程中切勿断电、拔线或关闭页面。尽管内置双读一致、备份核对与全量回读校验，但任何因程序问题、供电/线材中断或硬件差异导致的设备异常或变砖，均由使用者自行承担风险。
            </p>
          </section>
        </div>

        <div className="mt-6 flex justify-end">
          <button
            type="button"
            onClick={onClose}
            className="min-h-11 border border-muted px-5 text-sm font-bold text-ink hover:border-ink"
          >
            知道了
          </button>
        </div>
      </div>
    </div>
  );
}

export function SaveRecord({
  viewer,
  plan,
  verified,
  endedAt,
}: {
  viewer: Viewer;
  plan: Plan;
  verified: boolean;
  endedAt: string;
}) {
  function save() {
    const record = {
      completedAt: endedAt,
      product: "HDZero Quad Viewer",
      source: viewer.version,
      target: plan.version,
      action: plan.restoring ? "restore" : "logo",
      result: verified ? "readback_verified" : "interrupted_unknown",
      backupSha256: viewer.hash,
      intendedSha256: plan.hash,
      scopeBytes: viewer.current.byteLength,
      plannedUnitKiB: size(plan.version),
      plannedAddresses: plan.addresses.map(
        (address) => "0x" + address.toString(16),
      ),
      screenVerified: false,
    };
    const link = document.createElement("a");
    const url = URL.createObjectURL(
      new Blob([JSON.stringify(record, null, 2) + "\n"], {
        type: "application/json",
      }),
    );
    link.href = url;
    link.download =
      "QuadViewer-" +
      plan.version +
      "-" +
      record.result +
      "-" +
      plan.hash.slice(0, 12) +
      ".json";
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }
  return (
    <button type="button" className={small} onClick={save}>
      <Download size={16} />
      {verified ? "导出校验记录" : "导出中断记录"}
    </button>
  );
}

export function Steps({ step, fromFile }: { step: number; fromFile: boolean }) {
  const steps = fromFile
    ? ["备份", "改图", "预检"]
    : ["连接", "备份", "改图", "确认", "完成"];
  return (
    <ol
      aria-label={fromFile ? "离线预检进度" : "刷写进度"}
      className="flex gap-1.5"
    >
      {steps.map((name, index) => (
        <li
          key={name}
          aria-current={step === index ? "step" : undefined}
          className={
            "flex min-w-0 flex-1 items-center gap-1 border-b-2 pb-2 text-xs " +
            (step === index
              ? "border-live font-bold text-ink"
              : index < step
                ? "border-live-ink text-live-ink"
                : "border-hair text-muted")
          }
        >
          {index < step && <Check size={13} aria-label="已完成" />}
          <span className="truncate">{name}</span>
        </li>
      ))}
    </ol>
  );
}

export function Details({
  hash,
  addresses,
  title = "校验值",
}: {
  hash: string;
  addresses?: number[];
  title?: string;
}) {
  return (
    <details className="text-xs text-muted">
      <summary className="min-h-11 cursor-pointer py-3">
        {title} <span className="ml-1 font-mono">{hash.slice(0, 12)}…</span>
      </summary>
      <p className="break-all font-mono leading-5">SHA-256 · {hash}</p>
      {!!addresses?.length && (
        <p className="mt-2 break-words font-mono leading-5">
          {addresses
            .map((n) => "0x" + n.toString(16).toUpperCase())
            .join(" · ")}
        </p>
      )}
    </details>
  );
}

export function FileButton({
  title,
  choose,
  main,
  disabled,
}: {
  title: string;
  choose: (file: File) => void;
  main?: boolean;
  disabled?: boolean;
}) {
  const picker = useRef<HTMLInputElement>(null);
  return (
    <div>
      <input
        hidden
        type="file"
        accept=".bin"
        aria-label={title}
        ref={picker}
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (file) choose(file);
        }}
      />
      <button
        type="button"
        className={main ? primary : small}
        disabled={disabled}
        onClick={() => picker.current?.click()}
      >
        <FileUp size={17} />
        {title}
      </button>
    </div>
  );
}

export function Connect({
  supported,
  inspect,
  open,
}: {
  supported: boolean | null;
  inspect: () => void;
  open: (file: File) => void;
}) {
  return (
    <>
      <h2 className="text-xl font-bold">连接设备</h2>
      <ul className="grid gap-3 text-sm leading-6">
        <li className="flex items-center gap-3">
          <Power size={18} className="shrink-0 text-live-ink" />
          <span>大飞手独立供电</span>
        </li>
        <li className="flex items-center gap-3">
          <Cable size={18} className="shrink-0 text-live-ink" />
          <span>
            插 USB-C，选 <span className="font-mono text-ink">USB UART-LPT</span>
          </span>
        </li>
      </ul>
      {supported === false ? (
        <p
          role="alert"
          className="border-l-2 border-ink pl-3 text-sm leading-6"
        >
          当前浏览器不支持 WebUSB，请改用电脑版 Chrome 或 Edge。
        </p>
      ) : (
        <div className="pt-2">
          <button
            type="button"
            className={primary}
            onClick={inspect}
            disabled={!supported}
          >
            <Usb size={19} />
            连接并读取
          </button>
          <p className="mt-2 text-center text-xs text-muted">
            仅双读识别，不会写入
          </p>
        </div>
      )}
      <div className="grid gap-1 border-t border-hair pt-3">
        <FileButton title="导入本地备份" choose={open} />
        <details>
          <summary className={small + " cursor-pointer text-muted"}>
            连不上？
          </summary>
          <p className={note + " pb-2"}>
            确认已独立供电、使用可传数据的 USB 线直连电脑，并关闭占用 CH341
            的其他软件。
          </p>
        </details>
      </div>
    </>
  );
}

export function ViewerInfo({
  viewer,
  showPreview = true,
  badge,
}: {
  viewer: Viewer;
  showPreview?: boolean;
  badge?: string;
}) {
  return (
    <div className="grid gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
        <p className="font-bold">
          {label(viewer.version)} · {viewer.current.length / 65536} 块
        </p>
        <p className="flex items-center gap-1 text-live-ink">
          {badge ? (
            <>
              <Check size={15} />
              {badge}
            </>
          ) : viewer.source === "file" ? (
            "本地备份"
          ) : (
            <>
              <Check size={15} />
              双读一致
            </>
          )}
        </p>
      </div>
      {showPreview && viewer.preview && (
        <div className="border border-hair bg-black">
          <Screen logo={viewer.preview} full={false} />
        </div>
      )}
      <Details hash={viewer.hash} title="原始校验值" />
    </div>
  );
}

export function BackupPanel({
  viewer,
  downloaded,
  perform,
  setBackup,
}: {
  viewer: Viewer;
  downloaded: boolean;
  perform: (stage: string, task: () => Promise<void>) => Promise<void>;
  setBackup: (value: Backup) => void;
}) {
  return (
    <>
      <h2 className="text-xl font-bold">
        {downloaded ? "核对下载的备份" : "先保存备份"}
      </h2>
      <ViewerInfo viewer={viewer} />
      {downloaded ? (
        <>
          <p className={note}>选回刚下载的 .bin 文件，逐字节核对后继续。</p>
          <FileButton
            title="选择刚下载的备份"
            main
            choose={(file) =>
              void perform("核对下载的备份", async () => {
                await verifyBackup(file, viewer.current);
                setBackup(file);
              })
            }
          />
          <button
            type="button"
            className={small}
            onClick={() => setBackup(null)}
          >
            重新保存
          </button>
        </>
      ) : (
        <>
          <p className={note}>
            保存当前 FPGA 固件，还原时用它恢复。
            {viewer.version === "V9" && "V9 备份仅供留档，不能刷回。"}
          </p>
          <button
            type="button"
            className={primary}
            onClick={() =>
              void perform("保存并校验备份", async () => {
                setBackup(
                  (await saveBackup(viewer.current, viewer.hash)) ??
                    "downloaded",
                );
              })
            }
          >
            <Download size={18} />
            保存备份
          </button>
        </>
      )}
    </>
  );
}

export function ChangeSummary({
  viewer,
  plan,
}: {
  viewer: Viewer;
  plan: Plan;
}) {
  const next = plan.version;
  return (
    <div className="grid gap-1">
      <div className="flex flex-wrap items-center justify-between gap-2 text-sm font-semibold">
        <span className="flex items-center gap-1.5">
          {viewer.version === next ? (
            label(next)
          ) : (
            <>
              {label(viewer.version)}
              <ArrowRight size={15} className="text-muted" />
              {label(next)}
            </>
          )}
          <span className="text-muted">·</span>
          <span>
            {plan.addresses.length} {unit(next)}（
            {plan.addresses.length * size(next)} KiB）
          </span>
        </span>
        <span className="font-mono text-xs tabular-nums text-muted">
          {plan.changed.toLocaleString("zh-CN")} B
        </span>
      </div>
      <Details
        hash={plan.hash}
        title="校验值与地址"
        addresses={plan.addresses}
      />
    </div>
  );
}
