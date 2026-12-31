import { ArrowLeft, Check, CircleAlert, CircleHelp, Usb } from "lucide-react";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import LogoEditor, { Screen } from "./LogoEditor";
import {
  BackupPanel,
  ChangeSummary,
  Connect,
  Details,
  FileButton,
  GuideModal,
  SaveRecord,
  Steps,
  ViewerInfo,
  label,
  note,
  primary,
  small,
  unit,
} from "./FlashPanels";
import { requestProgrammer, supportsWebUsb } from "./_lib/ch341";
import { WriteInterrupted } from "./_lib/flash";
import type { EncodedLogo } from "./_lib/logo";
import {
  applyPlan,
  connectViewer,
  createPlan,
  openPreview,
  type Backup,
  type Intent,
  type Plan,
  type Viewer,
} from "./_lib/workflow";

const subscribe = () => () => {};
type Stage = { title: string; fraction: number | null; usb: boolean };

function message(error: unknown, stage: string) {
  if (error instanceof DOMException) {
    if (error.name === "AbortError") return "已取消选择，设备内容没有变化。";
    if (error.name === "NotFoundError")
      return stage === "选择 USB 设备"
        ? "未选择设备。请检查数据线，再选择 USB UART-LPT。"
        : "找不到文件，请检查文件是否被移动或删除。";
    if (error.name === "NotAllowedError" || error.name === "SecurityError")
      return "没有访问权限，请检查浏览器对设备或文件的授权。";
    if (error.name === "NetworkError")
      return "无法访问设备，请关闭占用 CH341 的程序后重新连接。";
  }
  return error instanceof Error
    ? error.message
    : "操作未完成，请保持设备供电。";
}

export default function Flasher() {
  const supported = useSyncExternalStore(subscribe, supportsWebUsb, () => null);
  const [logo, setLogo] = useState<EncodedLogo | null>(null);
  const [viewer, setViewer] = useState<Viewer | null>(null);
  const [backup, setBackup] = useState<Backup>(null);
  const [plan, setPlan] = useState<Plan | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [error, setError] = useState("");
  const [halted, setHalted] = useState(false);
  const [done, setDone] = useState<Plan | null>(null);
  const [endedAt, setEndedAt] = useState("");
  const [status, setStatus] = useState<Stage | null>(null);
  const [whiteDemo, setWhiteDemo] = useState(false);
  const [edited, setEdited] = useState(false);
  const [compare, setCompare] = useState<"target" | "source">("target");
  const [showGuide, setShowGuide] = useState(false);
  const running = useRef(false);
  const writing = useRef(false);
  const connection = useRef<AbortController | null>(null);
  const busy = status !== null;
  const fromFile = viewer?.source === "file";
  const monochrome = viewer ? viewer.version === "106D" : whiteDemo;
  const verified = !!backup && backup !== "downloaded";
  const step = fromFile
    ? plan
      ? 2
      : 1
    : done
      ? 4
      : plan
        ? 3
        : verified
          ? 2
          : viewer
            ? 1
            : 0;
  const panel = useRef<HTMLElement>(null);

  function release() {
    const last = connection.current;
    connection.current = null;
    last?.abort();
  }
  function reset() {
    release();
    setViewer(null);
    setBackup(null);
    setPlan(null);
    setConfirmed(false);
    setDone(null);
    setEndedAt("");
    setError("");
    setCompare("target");
    if (viewer) setWhiteDemo(viewer.version === "106D");
  }
  function adopt(next: Viewer) {
    if (monochrome !== (next.version === "106D")) setLogo(null);
    setViewer(next);
  }
  const changeLogo = useCallback((value: EncodedLogo | null) => {
    setLogo(value);
  }, []);
  function disconnect() {
    reset();
    setError("USB 已断开。本次确认已失效，请重新连接并读取。");
  }
  useEffect(
    () => () => {
      if (!writing.current) release();
    },
    [],
  );
  useEffect(() => {
    if (!busy && !halted) return;
    function warn(event: BeforeUnloadEvent) {
      event.preventDefault();
      event.returnValue = true;
    }
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [busy, halted]);
  // Keep the action in view on small screens. Do not move the page on slider changes.
  useEffect(() => {
    if (
      (busy || plan || done || error || halted) &&
      panel.current &&
      window.innerWidth < 1024
    )
      panel.current.scrollIntoView({ block: "start" });
  }, [busy, plan, done, error, halted]);

  function progress(title: string, fraction: number) {
    setStatus({ title, fraction, usb: true });
  }
  async function perform(
    stage: string,
    task: () => Promise<void>,
    usb = false,
  ) {
    if (running.current || halted) return;
    running.current = true;
    setError("");
    setConfirmed(false);
    setStatus({ title: stage, fraction: null, usb });
    let interrupted = false;
    try {
      await task();
    } catch (e) {
      if (e instanceof WriteInterrupted) {
        interrupted = true;
        setHalted(true);
      }
      setError(message(e, stage));
    } finally {
      running.current = false;
      setStatus(null);
      if (!interrupted && connection.current?.signal.aborted) disconnect();
    }
  }
  function inspect() {
    void perform(
      "选择 USB 设备",
      async () => {
        reset();
        const controller = new AbortController();
        connection.current = controller;
        controller.signal.addEventListener(
          "abort",
          () => {
            if (connection.current === controller && !running.current)
              disconnect();
          },
          { once: true },
        );
        try {
          const device = await requestProgrammer(controller);
          const next = await connectViewer(device, progress);
          if (controller.signal.aborted)
            throw new Error("USB 已断开，请重新读取。");
          adopt(next);
        } catch (e) {
          release();
          throw e;
        }
      },
      true,
    );
  }
  function prepare(intent: Intent) {
    if (!viewer || (!fromFile && !verified)) return;
    void perform("核对开机图和变化范围", async () => {
      const next = await createPlan(viewer, intent);
      setCompare("target");
      setPlan(next);
    });
  }
  function write() {
    if (
      !viewer ||
      viewer.source !== "usb" ||
      !plan ||
      !verified ||
      !confirmed ||
      !plan.changed
    )
      return;
    void perform(
      "复核本地备份",
      async () => {
        writing.current = true;
        try {
          await applyPlan(viewer, plan, backup, confirmed, progress);
          release();
          setDone(plan);
        } catch (e) {
          if (!(e instanceof WriteInterrupted)) reset();
          throw e;
        } finally {
          setEndedAt(new Date().toISOString());
          writing.current = false;
          release();
        }
      },
      true,
    );
  }
  function back() {
    setConfirmed(false);
    setCompare("target");
    setPlan(null);
    setError("");
  }

  function actions() {
    if (halted)
      return (
        <>
          <div className="flex items-center gap-3">
            <CircleAlert size={26} className="shrink-0 text-ink" />
            <h2 className="text-xl font-bold">写入中断，已锁定操作</h2>
          </div>
          <p className="border-l-2 border-ink pl-3 text-sm font-bold leading-6">
            保持供电和 USB 连接，勿重启、刷新或重试。
          </p>
          <p className={note}>
            保留原始备份和报错信息，用原生工具先只读检查再恢复。
          </p>
          {viewer && <Details hash={viewer.hash} title="原始备份" />}
          {plan && (
            <Details
              hash={plan.hash}
              title="预期目标"
              addresses={plan.addresses}
            />
          )}
          {viewer && plan && (
            <SaveRecord
              viewer={viewer}
              plan={plan}
              verified={false}
              endedAt={endedAt}
            />
          )}
        </>
      );
    if (status)
      return (
        <div role="status" className="grid gap-4">
          <h2 className="text-xl font-bold">{status.title}</h2>
          {status.fraction !== null && (
            <div>
              <p className="font-display text-5xl font-bold tabular-nums">
                {Math.floor(status.fraction * 100)}%
              </p>
              <progress
                className="h-2 w-full accent-live"
                max={1}
                value={status.fraction}
                aria-label={status.title}
              />
            </div>
          )}
          <p className={note}>
            {status.usb
              ? status.title === "选择 USB 设备"
                ? "在弹窗中选 USB UART-LPT 并连接。"
                : "勿断电、拔线或切换页面。"
              : "正在本机处理…"}
          </p>
        </div>
      );
    if (done)
      return (
        <div role="status" className="grid gap-4">
          <div className="flex items-center gap-2.5">
            <Check size={28} className="shrink-0 text-live-ink" />
            <h2 className="text-xl font-bold">
              {done.restoring ? "恢复" : "写入"}完成，
              {done.desired.length / 65536} 块回读一致
            </h2>
          </div>
          <p className="border-l-2 border-live-ink pl-3 text-sm leading-6">
            拔下 USB 并重新上电，确认开机画面。保留原始备份。
          </p>
          <p className="font-mono text-xs text-muted">
            {label(done.version)} · {done.addresses.length} {unit(done.version)}{" "}
            · USB 已释放
          </p>
          <Details
            hash={done.hash}
            addresses={done.addresses}
            title="校验值与地址"
          />
          <button type="button" className={primary} onClick={reset}>
            完成
          </button>
          {viewer && (
            <SaveRecord
              viewer={viewer}
              plan={done}
              verified
              endedAt={endedAt}
            />
          )}
        </div>
      );
    if (!viewer)
      return (
        <Connect
          supported={supported}
          inspect={inspect}
          open={(file) =>
            void perform("校验本地备份", async () => {
              adopt(await openPreview(file));
            })
          }
        />
      );
    if (!fromFile && !verified)
      return (
        <BackupPanel
          viewer={viewer}
          downloaded={backup === "downloaded"}
          perform={perform}
          setBackup={setBackup}
        />
      );
    const experimental = viewer.version === "106D";
    if (plan) {
      const unchanged = plan.changed === 0;
      return (
        <>
          <h2 className="text-xl font-bold">
            {unchanged
              ? "画面相同，无需写入"
              : fromFile
                ? "预检通过"
                : plan.restoring
                  ? "确认恢复"
                  : "确认刷写"}
          </h2>
          <ChangeSummary viewer={viewer} plan={plan} />
          {unchanged || fromFile ? (
            <p role="status" className={note}>
              {fromFile ? "仅比对本地备份，未写入设备。" : "未改动设备。"}
            </p>
          ) : (
            <>
              <p className={note}>
                {experimental
                  ? "106D 网页刷写尚未实机验收，仅限测试备机。"
                  : plan.version !== viewer.version
                    ? "本次会更换固件模板。"
                    : ""}
                写入中勿断电，中断需用原生工具恢复。
              </p>
              <label className="flex min-h-11 items-start gap-3 text-sm leading-6">
                <input
                  type="checkbox"
                  className="mt-1 size-5 shrink-0 accent-live"
                  checked={confirmed}
                  onChange={(e) => setConfirmed(e.target.checked)}
                />
                {experimental
                  ? "已核对画面与备份，确认使用测试备机并独立供电。"
                  : "已核对画面与备份，设备保持独立供电。"}
              </label>
              <button
                type="button"
                className={primary}
                disabled={!confirmed}
                onClick={write}
              >
                {plan.restoring ? "确认恢复" : "确认刷写"} ·{" "}
                {plan.addresses.length} {unit(plan.version)}
              </button>
            </>
          )}
          <button type="button" className={small} onClick={back}>
            <ArrowLeft size={16} />
            返回修改
          </button>
        </>
      );
    }
    const needsTemplate = !experimental && viewer.version !== "V10";
    return (
      <>
        <h2 className="text-xl font-bold">
          {fromFile ? "编辑并预检" : "选择开机图"}
        </h2>
        <ViewerInfo
          viewer={viewer}
          showPreview={false}
          badge={fromFile ? undefined : "已备份"}
        />
        {needsTemplate && (
          <p className={note}>首次换图需选择 V10 包内的 longxl.bin。</p>
        )}
        {!edited && (
          <p className={note}>在左侧输入呼号或上传图片后即可继续。</p>
        )}
        {needsTemplate ? (
          <FileButton
            title="选择 V10 模板并核对"
            main
            disabled={!logo || !edited}
            choose={(template) => {
              if (logo) prepare({ type: "logo", logo, template });
            }}
          />
        ) : (
          <button
            type="button"
            className={primary}
            disabled={!logo || !edited}
            onClick={() => {
              if (logo) prepare({ type: "logo", logo });
            }}
          >
            {fromFile ? "预检改动范围" : "核对并准备刷写"}
          </button>
        )}
        <details className="border-t border-hair pt-1">
          <summary className={small + " cursor-pointer text-muted"}>
            {fromFile ? "比对另一份备份" : "从备份恢复"}
          </summary>
          <p className={note + " pb-2"}>
            {experimental
              ? "选择同机 28 块备份或 16 MiB 镜像，仅恢复开机图区。"
              : "仅适用于完整固件，不能修复写入中断的设备。"}
          </p>
          <FileButton
            title="选择备份并对比"
            choose={(file) => prepare({ type: "restore", file })}
          />
        </details>
      </>
    );
  }
  const canCompare = !!viewer?.preview && !!plan?.preview;
  const shownPreview =
    canCompare && compare === "source" ? viewer.preview : plan?.preview ?? null;

  return (
    <div lang="zh-CN">
      {busy || halted ? (
        <div
          className="border-b border-hair py-4 text-center font-bold"
          role="status"
        >
          {halted
            ? "写入中断，保持供电"
            : status?.usb
              ? "写入中，勿拔线或断电"
              : "正在本机处理"}
        </div>
      ) : null}
      <main className="mx-auto max-w-6xl px-4 py-6 sm:px-6 sm:py-8">
        <header className="mb-6 flex flex-wrap items-center justify-between gap-3">
          <h1 className="font-display text-3xl font-bold leading-none tracking-[0.01em] sm:text-4xl">
            HDZero Quad Viewer
            <span className="ml-3 font-sans text-lg font-semibold text-muted sm:text-xl">
              开机图
            </span>
          </h1>
          {!busy && !halted && (
            <button
              type="button"
              onClick={() => setShowGuide(true)}
              className="inline-flex min-h-11 items-center gap-1.5 text-sm font-semibold text-muted transition-colors duration-150 hover:text-ink"
            >
              <CircleHelp size={17} />
              使用说明
            </button>
          )}
        </header>
        {showGuide && <GuideModal onClose={() => setShowGuide(false)} />}
        <div className="grid items-start gap-8 lg:grid-cols-[1.8fr_1fr]">
          <div
            className={
              "min-w-0 " +
              (!viewer || (!fromFile && !verified) || busy || plan || halted
                ? "max-lg:order-2"
                : "")
            }
          >
            <div hidden={!!plan || !!done}>
              <LogoEditor
                logo={logo}
                onChange={changeLogo}
                locked={busy || !!plan || halted || !!done}
                onEdit={() => {
                  setEdited(true);
                  setError("");
                }}
                monochrome={monochrome}
                onDemoChange={
                  !viewer && !busy
                    ? (value) => {
                        setLogo(null);
                        setWhiteDemo(value);
                      }
                    : undefined
                }
              />
            </div>
            {plan && (
              <div>
                <div className="flex flex-wrap items-center justify-between gap-3 pb-3">
                  {canCompare ? (
                    <div
                      className="inline-flex bg-panel p-1"
                      role="group"
                      aria-label="切换新旧开机图"
                    >
                      {[
                        {
                          key: "target" as const,
                          text: done
                            ? "已写入画面"
                            : plan.restoring
                              ? "恢复后画面"
                              : "新开机图",
                        },
                        { key: "source" as const, text: "原开机图" },
                      ].map((item) => {
                        const active = compare === item.key;
                        return (
                          <button
                            key={item.key}
                            type="button"
                            aria-pressed={active}
                            onClick={() => setCompare(item.key)}
                            className={
                              "min-h-11 px-3 text-sm font-semibold transition-colors duration-150 " +
                              (active
                                ? "bg-zone text-ink"
                                : "text-muted hover:text-ink")
                            }
                          >
                            {item.text}
                          </button>
                        );
                      })}
                    </div>
                  ) : (
                    <span className="inline-flex min-h-11 items-center text-sm font-semibold text-ink">
                      {done
                        ? "已校验画面"
                        : plan.restoring
                          ? "恢复后预览"
                          : "新开机图"}
                    </span>
                  )}
                  <span className="font-mono text-xs text-muted">
                    {label(plan.version)} · 1280 × 720
                  </span>
                </div>
                {shownPreview ? (
                  <div className="border border-hair bg-black">
                    <Screen logo={shownPreview} full />
                  </div>
                ) : (
                  <p className="border-l-2 border-ink bg-panel p-6 text-sm leading-6">
                    已识别 {label(plan.version)}{" "}
                    固件（此版本无图预览，请核对校验值）。
                  </p>
                )}
              </div>
            )}
          </div>
          <aside
            ref={panel}
            aria-label="设备刷写"
            className="grid min-w-0 scroll-mt-4 gap-5 border-t-4 border-live bg-panel p-5 sm:p-6"
          >
            <Steps step={step} fromFile={fromFile} />
            {error && !halted && (
              <p
                role="alert"
                className="border-l-2 border-ink pl-3 text-sm leading-6"
              >
                {error}
              </p>
            )}
            {actions()}
            {halted && (
              <p role="alert" className="text-sm leading-6">
                {error}
              </p>
            )}
            {!busy && !halted && !done && viewer && (!plan || fromFile) && (
              <button
                type="button"
                className={small + " border-t border-hair pt-2 text-muted"}
                onClick={reset}
              >
                <Usb size={16} />
                {fromFile ? "退出预览" : "断开设备"}
              </button>
            )}
          </aside>
        </div>
      </main>
    </div>
  );
}
