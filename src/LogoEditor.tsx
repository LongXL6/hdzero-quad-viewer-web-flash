import {
  ImagePlus,
  Maximize,
  Maximize2,
  RotateCcw,
  ScanLine,
  Type,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { readImage } from "./_lib/input";
import {
  encodeLogo,
  LOGO_HEIGHT as H,
  LOGO_WIDTH as W,
  silhouetteRecords,
  type EncodedLogo,
} from "./_lib/logo";
import { encode106d } from "./_lib/logo106d";
import type { LogoEncodeReply, LogoEncodeRequest } from "./_lib/logo.worker";

const STAGE_W = 1280;
const STAGE_H = 720;
const SAFE_X = (STAGE_W - W) / 2;
const SAFE_Y = (STAGE_H - H) / 2;
const SNAP_PX = 6;
const MIN_SCALE = 10;
const MAX_SCALE = 250;

type Source = { text: string } | { image: ImageBitmap; name: string };
type Placement = { scale: number; cx: number; cy: number };
type Metrics = { width: number; height: number; left: number; top: number };
type Rect = { x: number; y: number; w: number; h: number };
type Corner = "nw" | "ne" | "sw" | "se";

type DragState =
  | {
      kind: "move";
      pointerId: number;
      startClientX: number;
      startClientY: number;
      startCx: number;
      startCy: number;
      pxPerClientX: number;
      pxPerClientY: number;
    }
  | {
      kind: "resize";
      pointerId: number;
      corner: Corner;
      centerClientX: number;
      centerClientY: number;
      startDist: number;
      startScale: number;
    };

// Fast 256-step LUT mapping luminance -> approximate V10 green RGB for <1ms live preview during drag.
const GREEN_LUT = Array.from({ length: 256 }, (_, l) => {
  if (l < 8) return [0, 0, 0] as const;
  const t = l / 255;
  return [
    Math.round(Math.min(219, 10 + t * 209)),
    Math.round(Math.min(244, 18 + t * 226)),
    Math.round(Math.min(191, 8 + t * 183)),
  ] as const;
});

function measureSource(source: Source): Metrics | null {
  if ("image" in source) {
    if (!source.image.width || !source.image.height) return null;
    return {
      width: source.image.width,
      height: source.image.height,
      left: 0,
      top: 0,
    };
  }
  const text = source.text.trim();
  if (!text) return null;
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  ctx.font =
    "800 160px " +
    getComputedStyle(document.documentElement).getPropertyValue(
      "--font-display",
    );
  const m = ctx.measureText(text);
  const left = m.actualBoundingBoxLeft;
  const top = m.actualBoundingBoxAscent;
  const width = left + m.actualBoundingBoxRight;
  const height = top + m.actualBoundingBoxDescent;
  if (!width || !height) return null;
  return { width, height, left, top };
}

function layerRect(metrics: Metrics, { scale, cx, cy }: Placement): Rect {
  const ratio = (Math.min(W / metrics.width, H / metrics.height) * scale) / 100;
  const w = metrics.width * ratio;
  const h = metrics.height * ratio;
  return {
    x: W / 2 + cx - w / 2,
    y: H / 2 + cy - h / 2,
    w,
    h,
  };
}

function clampOffset(
  cx: number,
  cy: number,
  rectW: number,
  rectH: number,
): { cx: number; cy: number } {
  const margin = 24;
  const maxX = W / 2 + rectW / 2 - margin;
  const maxY = H / 2 + rectH / 2 - margin;
  return {
    cx: Math.max(-maxX, Math.min(maxX, cx)),
    cy: Math.max(-maxY, Math.min(maxY, cy)),
  };
}

function drawSourceToContext(
  ctx: CanvasRenderingContext2D,
  source: Source,
  metrics: Metrics,
  rect: Rect,
) {
  const ratio = rect.w / metrics.width;
  ctx.save();
  ctx.translate(rect.x, rect.y);
  ctx.scale(ratio, ratio);
  if ("image" in source) {
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(source.image, 0, 0);
  } else {
    ctx.font =
      "800 160px " +
      getComputedStyle(document.documentElement).getPropertyValue(
        "--font-display",
      );
    ctx.fillStyle = "white";
    ctx.fillText(source.text.trim(), metrics.left, metrics.top);
  }
  ctx.restore();
}

function rasterize(
  source: Source,
  metrics: Metrics,
  placement: Placement,
): Uint8ClampedArray {
  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("无法绘制开机图。");
  drawSourceToContext(ctx, source, metrics, layerRect(metrics, placement));
  return ctx.getImageData(0, 0, W, H).data;
}

function fastTint(
  pixels: Uint8ClampedArray,
  monochrome: boolean,
  solid: boolean,
): ImageData {
  const out = new Uint8ClampedArray(W * H * 4);
  for (let i = 0; i < pixels.length; i += 4) {
    const a = pixels[i + 3];
    if (a < 16) {
      out[i + 3] = 255;
      continue;
    }
    const r = (pixels[i] * a) / 255;
    const g = (pixels[i + 1] * a) / 255;
    const b = (pixels[i + 2] * a) / 255;
    if (monochrome) {
      const lit = Math.max(r, g, b) >= 100 ? 255 : 0;
      out[i] = lit;
      out[i + 1] = lit;
      out[i + 2] = lit;
      out[i + 3] = 255;
    } else if (solid) {
      const lit = Math.max(r, g, b) >= 100;
      out[i] = lit ? 161 : 0;
      out[i + 1] = lit ? 206 : 0;
      out[i + 2] = lit ? 112 : 0;
      out[i + 3] = 255;
    } else {
      const lum = Math.min(255, Math.round(0.25 * r + 0.55 * g + 0.2 * b));
      const [gr, gg, gb] = GREEN_LUT[lum];
      out[i] = gr;
      out[i + 1] = gg;
      out[i + 2] = gb;
      out[i + 3] = 255;
    }
  }
  return new ImageData(out, W, H);
}

function suggestedSize(image: ImageBitmap) {
  const metrics = {
    width: image.width,
    height: image.height,
    left: 0,
    top: 0,
  };
  for (let scale = 100; scale > 40; scale -= 2) {
    const pixels = rasterize(
      { image, name: "" },
      metrics,
      { scale, cx: 0, cy: 0 },
    );
    if (silhouetteRecords(pixels) <= 4000) return scale;
  }
  return 40;
}

export function Screen({
  logo,
  full,
}: {
  logo: EncodedLogo | null;
  full: boolean;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const ctx = canvas.current?.getContext("2d");
    if (!ctx) return;
    const { width, height } = ctx.canvas;
    ctx.fillStyle = "black";
    ctx.fillRect(0, 0, width, height);
    if (logo)
      ctx.putImageData(
        new ImageData(logo.rgba, W, H),
        (width - W) / 2,
        (height - H) / 2,
      );
  }, [logo, full]);
  return (
    <canvas
      ref={canvas}
      width={full ? STAGE_W : W}
      height={full ? STAGE_H : H}
      aria-label={full ? "开机整屏模拟" : "开机图编码预览"}
      className="block w-full"
    />
  );
}

const initial: Placement = { scale: 82, cx: 0, cy: 0 };

export default function LogoEditor({
  logo,
  onChange,
  locked,
  monochrome = false,
  onDemoChange,
  onEdit,
}: {
  logo: EncodedLogo | null;
  onChange: (logo: EncodedLogo | null) => void;
  locked: boolean;
  monochrome?: boolean;
  onDemoChange?: (white: boolean) => void;
  onEdit: () => void;
}) {
  const [source, setSource] = useState<Source>({ text: "FPV SUPER APP" });
  const [placement, setPlacement] = useState<Placement>(initial);
  const [full, setFull] = useState(true);
  const [solid, setSolid] = useState(false);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [encoding, setEncoding] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [selected, setSelected] = useState(true);
  const [fileDragOver, setFileDragOver] = useState(false);
  const [snapped, setSnapped] = useState<{ x: boolean; y: boolean }>({
    x: false,
    y: false,
  });
  const [fontsReady, setFontsReady] = useState(false);

  const picker = useRef<HTMLInputElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const stageCanvasRef = useRef<HTMLCanvasElement>(null);
  const zoomCanvasRef = useRef<HTMLCanvasElement>(null);
  const zoomWrapRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<DragState | null>(null);
  const workerRef = useRef<Worker | null>(null);
  const workerBusyRef = useRef(false);
  const fallbackRef = useRef<{ id: number; run: () => void } | null>(null);
  const reqIdRef = useRef(0);
  const encodedForIdRef = useRef<number>(0);

  useEffect(() => {
    let active = true;
    void document.fonts?.ready.then(() => {
      if (active) setFontsReady(true);
    });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    return () => {
      if ("image" in source) source.image.close();
    };
  }, [source]);

  useEffect(() => {
    return () => {
      workerRef.current?.terminate();
      workerRef.current = null;
    };
  }, []);

  const metrics = useMemo(() => {
    void fontsReady;
    return typeof document !== "undefined" ? measureSource(source) : null;
  }, [source, fontsReady]);
  const currentRect = useMemo(
    () => (metrics ? layerRect(metrics, placement) : null),
    [metrics, placement],
  );

  // Paint the live interactive canvas at 60fps.
  // Uses exact hardware pixels when up-to-date, otherwise instant <1ms hardware-tinted pixels.
  const paintStage = useCallback(
    (
      exactLogo: EncodedLogo | null,
      liveSource: Source,
      liveMetrics: Metrics | null,
      livePlacement: Placement,
      showOverflowGhost: boolean,
    ) => {
      const stageCanvas = stageCanvasRef.current;
      const zoomCanvas = zoomCanvasRef.current;
      const exactValid =
        exactLogo !== null && encodedForIdRef.current === reqIdRef.current;

      let bandImage: ImageData | null = null;
      if (exactValid) {
        bandImage = new ImageData(exactLogo.rgba, W, H);
      } else if (liveMetrics) {
        const raw = rasterize(liveSource, liveMetrics, livePlacement);
        bandImage = fastTint(raw, monochrome, solid);
      }

      if (stageCanvas) {
        const ctx = stageCanvas.getContext("2d");
        if (ctx) {
          ctx.fillStyle = "black";
          ctx.fillRect(0, 0, STAGE_W, STAGE_H);
          // Show faint overflow ghost outside 1136x160 only while actively dragging/resizing.
          if (showOverflowGhost && liveMetrics) {
            const rect = layerRect(liveMetrics, livePlacement);
            ctx.save();
            ctx.globalAlpha = 0.22;
            ctx.translate(SAFE_X, SAFE_Y);
            drawSourceToContext(ctx, liveSource, liveMetrics, rect);
            ctx.restore();
            ctx.fillStyle = "black";
            ctx.fillRect(SAFE_X, SAFE_Y, W, H);
          }
          if (bandImage) {
            ctx.putImageData(bandImage, SAFE_X, SAFE_Y);
          }
        }
      }

      if (zoomCanvas) {
        const ctx = zoomCanvas.getContext("2d");
        if (ctx) {
          ctx.fillStyle = "black";
          ctx.fillRect(0, 0, W, H);
          if (bandImage) ctx.putImageData(bandImage, 0, 0);
        }
      }
    },
    [monochrome, solid],
  );

  // Immediately repaint whenever source, placement, mode, font readiness, or encoded logo changes.
  useEffect(() => {
    void fontsReady;
    paintStage(logo, source, metrics, placement, dragging);
  }, [logo, source, metrics, placement, dragging, fontsReady, paintStage]);

  // Center 1:1 scroll strip near layer center when switching into 1:1 view.
  useEffect(() => {
    if (full) return;
    const strip = zoomWrapRef.current;
    if (!strip) return;
    const target = Math.max(
      0,
      Math.min(W - strip.clientWidth, W / 2 + placement.cx - strip.clientWidth / 2),
    );
    strip.scrollLeft = target;
  }, [full, placement.cx]);

  // Background exact hardware encoding via Web Worker (non-blocking).
  // Runs right after drag/resize release or a short pause after typing.
  const runEncode = useCallback(
    (
      id: number,
      liveSource: Source,
      liveMetrics: Metrics,
      livePlacement: Placement,
    ) => {
      let pixels: Uint8ClampedArray;
      try {
        pixels = rasterize(liveSource, liveMetrics, livePlacement);
      } catch (e) {
        if (reqIdRef.current !== id) return;
        setEncoding(false);
        setError(e instanceof Error ? e.message : "无法生成预览。");
        onChange(null);
        return;
      }

      const fallbackMainThread = () => {
        try {
          const freshPixels = rasterize(liveSource, liveMetrics, livePlacement);
          const encoded = monochrome
            ? encode106d(freshPixels)
            : encodeLogo(freshPixels, solid);
          if (reqIdRef.current !== id) return;
          encodedForIdRef.current = id;
          setEncoding(false);
          setError("");
          onChange(encoded);
        } catch (e) {
          if (reqIdRef.current !== id) return;
          setEncoding(false);
          setError(e instanceof Error ? e.message : "无法生成预览。");
          onChange(null);
        }
      };

      if (typeof Worker === "undefined") {
        fallbackMainThread();
        return;
      }

      fallbackRef.current = { id, run: fallbackMainThread };

      try {
        // Terminate any slow in-flight DP job so the newest position never queues behind stale work.
        if (workerBusyRef.current && workerRef.current) {
          workerRef.current.terminate();
          workerRef.current = null;
          workerBusyRef.current = false;
        }
        if (!workerRef.current) {
          const worker = new Worker(
            new URL("./_lib/logo.worker.ts", import.meta.url),
            { type: "module" },
          );
          worker.onmessage = (event: MessageEvent<LogoEncodeReply>) => {
            workerBusyRef.current = false;
            const reply = event.data;
            if (reply.id !== reqIdRef.current) return;
            setEncoding(false);
            if ("error" in reply) {
              setError(reply.error);
              onChange(null);
            } else {
              encodedForIdRef.current = reply.id;
              setError("");
              onChange(reply.logo);
            }
          };
          worker.onerror = () => {
            workerBusyRef.current = false;
            worker.terminate();
            if (workerRef.current === worker) workerRef.current = null;
            const latest = fallbackRef.current;
            if (latest && latest.id === reqIdRef.current) latest.run();
          };
          workerRef.current = worker;
        }
        workerBusyRef.current = true;
        const msg: LogoEncodeRequest = { id, pixels, monochrome, solid };
        workerRef.current.postMessage(msg, [pixels.buffer]);
      } catch {
        fallbackMainThread();
      }
    },
    [monochrome, solid, onChange],
  );

  // Schedule exact background encode whenever inputs settle (immediately after drag ends, 60ms after typing).
  useEffect(() => {
    void fontsReady;
    if (dragging) return;
    if (!metrics) {
      reqIdRef.current++;
      const timer = setTimeout(() => {
        setEncoding(false);
        onChange(null);
        if ("text" in source && !source.text.trim()) {
          setError("请输入呼号或选择一张图片。");
        }
      }, 0);
      return () => clearTimeout(timer);
    }

    const id = ++reqIdRef.current;
    const delay = "text" in source ? 60 : 0;
    const timer = setTimeout(() => {
      setEncoding(true);
      runEncode(id, source, metrics, placement);
    }, delay);
    return () => clearTimeout(timer);
  }, [source, metrics, placement, monochrome, solid, dragging, fontsReady, runEncode, onChange]);

  function markDirty(contentChanged = false) {
    reqIdRef.current++;
    if (contentChanged) onEdit();
    setError("");
    onChange(null);
  }

  async function choose(file: File) {
    markDirty(true);
    setLoading(true);
    try {
      const image = await readImage(file);
      const scale = suggestedSize(image);
      setSolid(false);
      setSource({ image, name: file.name });
      setPlacement({ scale, cx: 0, cy: 0 });
      setSelected(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : "图片打开失败。");
      setSource({ text: "" });
    } finally {
      setLoading(false);
    }
  }

  function startMove(e: React.PointerEvent) {
    if (locked || loading || !full || !metrics || !stageRef.current) return;
    if (e.button !== 0) return;
    e.preventDefault();
    const box = stageRef.current.getBoundingClientRect();
    if (!box.width || !box.height) return;
    // Check if clicking inside the layer bounds (with generous 16px grab padding) to select/drag;
    // clicking far outside on empty black area deselects handles cleanly.
    const stageX = ((e.clientX - box.left) / box.width) * STAGE_W;
    const stageY = ((e.clientY - box.top) / box.height) * STAGE_H;
    const rect = layerRect(metrics, placement);
    const pad = 20;
    const hitLayer =
      stageX >= SAFE_X + rect.x - pad &&
      stageX <= SAFE_X + rect.x + rect.w + pad &&
      stageY >= SAFE_Y + rect.y - pad &&
      stageY <= SAFE_Y + rect.y + rect.h + pad;
    if (!hitLayer) {
      setSelected(false);
      return;
    }
    setSelected(true);
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    markDirty(false);
    setDragging(true);
    dragRef.current = {
      kind: "move",
      pointerId: e.pointerId,
      startClientX: e.clientX,
      startClientY: e.clientY,
      startCx: placement.cx,
      startCy: placement.cy,
      pxPerClientX: STAGE_W / box.width,
      pxPerClientY: STAGE_H / box.height,
    };
  }

  function onStageDragOver(e: React.DragEvent) {
    if (locked || loading) return;
    if (!e.dataTransfer.types.includes("Files")) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
    if (!fileDragOver) setFileDragOver(true);
  }

  function onStageDragLeave(e: React.DragEvent) {
    if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
    setFileDragOver(false);
  }

  function onStageDrop(e: React.DragEvent) {
    e.preventDefault();
    setFileDragOver(false);
    if (locked || loading) return;
    const file = e.dataTransfer.files?.[0];
    if (file) void choose(file);
  }

  function startResize(corner: Corner, e: React.PointerEvent) {
    if (locked || loading || !full || !metrics || !stageRef.current) return;
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const box = stageRef.current.getBoundingClientRect();
    if (!box.width || !box.height) return;
    const centerStageX = SAFE_X + W / 2 + placement.cx;
    const centerStageY = SAFE_Y + H / 2 + placement.cy;
    const centerClientX = box.left + (centerStageX / STAGE_W) * box.width;
    const centerClientY = box.top + (centerStageY / STAGE_H) * box.height;
    const startDist = Math.max(
      12,
      Math.hypot(e.clientX - centerClientX, e.clientY - centerClientY),
    );
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    markDirty(false);
    setDragging(true);
    dragRef.current = {
      kind: "resize",
      pointerId: e.pointerId,
      corner,
      centerClientX,
      centerClientY,
      startDist,
      startScale: placement.scale,
    };
  }

  function onPointerMove(e: React.PointerEvent) {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId || !metrics) return;
    if (drag.kind === "move") {
      let nextCx = drag.startCx + (e.clientX - drag.startClientX) * drag.pxPerClientX;
      let nextCy = drag.startCy + (e.clientY - drag.startClientY) * drag.pxPerClientY;
      const snapX = Math.abs(nextCx) <= SNAP_PX;
      const snapY = Math.abs(nextCy) <= SNAP_PX;
      if (snapX) nextCx = 0;
      if (snapY) nextCy = 0;
      const rect = layerRect(metrics, placement);
      const clamped = clampOffset(nextCx, nextCy, rect.w, rect.h);
      const next = { ...placement, cx: clamped.cx, cy: clamped.cy };
      setSnapped({ x: snapX, y: snapY });
      setPlacement(next);
      paintStage(null, source, metrics, next, true);
    } else {
      const dist = Math.hypot(
        e.clientX - drag.centerClientX,
        e.clientY - drag.centerClientY,
      );
      const nextScale = Math.round(
        Math.max(
          MIN_SCALE,
          Math.min(MAX_SCALE, drag.startScale * (dist / drag.startDist)),
        ),
      );
      const next = { ...placement, scale: nextScale };
      setPlacement(next);
      paintStage(null, source, metrics, next, true);
    }
  }

  function endDrag(e: React.PointerEvent) {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    dragRef.current = null;
    setDragging(false);
    setSnapped({ x: false, y: false });
  }

  const offCenter =
    Math.abs(placement.cx) > 0.5 || Math.abs(placement.cy) > 0.5;
  const outOfBounds =
    !!currentRect &&
    (currentRect.x < -0.5 ||
      currentRect.y < -0.5 ||
      currentRect.x + currentRect.w > W + 0.5 ||
      currentRect.y + currentRect.h > H + 0.5);
  const tight = !!logo && logo.records > 3800;

  // Layer box percentages in 1280x720 stage for interactive handles overlay.
  const overlayBox = currentRect
    ? {
        left: `${((SAFE_X + currentRect.x) / STAGE_W) * 100}%`,
        top: `${((SAFE_Y + currentRect.y) / STAGE_H) * 100}%`,
        width: `${(currentRect.w / STAGE_W) * 100}%`,
        height: `${(currentRect.h / STAGE_H) * 100}%`,
      }
    : null;

  return (
    <section aria-label="开机图预览与编辑" className="min-w-0">
      <div className="flex flex-wrap items-center justify-between gap-3 pb-2">
        {onDemoChange ? (
          <div
            className="inline-flex items-center gap-1"
            role="group"
            aria-label="硬件显示颜色"
          >
            {[
              { name: "V10 绿", white: false },
              { name: "106D 白", white: true },
            ].map((item) => {
              const active = monochrome === item.white;
              return (
                <button
                  key={item.name}
                  type="button"
                  aria-pressed={active}
                  className={
                    "inline-flex min-h-11 items-center gap-2 border-b-2 px-3 text-sm font-semibold transition-colors duration-150 " +
                    (active
                      ? "border-live text-ink"
                      : "border-transparent text-muted hover:text-ink")
                  }
                  onClick={() => {
                    if (!active) {
                      markDirty(false);
                      onDemoChange(item.white);
                    }
                  }}
                >
                  <span
                    aria-hidden
                    className={
                      "inline-block size-2.5 shrink-0 " +
                      (item.white ? "bg-band" : "")
                    }
                    style={
                      item.white
                        ? undefined
                        : { backgroundColor: "rgb(148 209 89)" }
                    }
                  />
                  {item.name}
                </button>
              );
            })}
          </div>
        ) : (
          <span className="inline-flex min-h-11 items-center gap-2 text-sm font-semibold text-ink">
            <span
              aria-hidden
              className={
                "inline-block size-2.5 shrink-0 " +
                (monochrome ? "bg-band" : "")
              }
              style={
                monochrome ? undefined : { backgroundColor: "rgb(148 209 89)" }
              }
            />
            {monochrome ? "106D 白" : "V10 绿"}
          </span>
        )}
        <div className="flex items-center gap-2">
          {tight && (
            <span
              className="font-mono text-xs tabular-nums text-muted"
              title="接近硬件 4095 色段上限"
            >
              {logo.records}/4095
            </span>
          )}
          <div
            className="inline-flex items-center gap-1"
            role="group"
            aria-label="预览比例"
          >
            {[
              { label: "整屏", icon: Maximize2, value: true },
              { label: "1:1", icon: ScanLine, value: false },
            ].map(({ label, icon: Icon, value }) => {
              const active = full === value;
              return (
                <button
                  key={label}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setFull(value)}
                  className={
                    "inline-flex min-h-11 items-center gap-1.5 border-b-2 px-3 text-sm font-semibold transition-colors duration-150 " +
                    (active
                      ? "border-live text-live-ink"
                      : "border-transparent text-muted hover:text-ink")
                  }
                >
                  <Icon size={15} />
                  {label}
                </button>
              );
            })}
          </div>
        </div>
      </div>

      <div
        ref={stageRef}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onDragOver={onStageDragOver}
        onDragLeave={onStageDragLeave}
        onDrop={onStageDrop}
        className={
          `group/stage relative grid w-full aspect-video grid-cols-1 items-center overflow-hidden border bg-black select-none ${full ? "" : "min-h-64"} ` +
          (fileDragOver ? "border-live-ink" : "border-hair")
        }
      >
        {full ? (
          <>
            <canvas
              ref={stageCanvasRef}
              width={STAGE_W}
              height={STAGE_H}
              aria-label="开机整屏画布，可直接拖动图层"
              onPointerDown={startMove}
              onDoubleClick={() => {
                if (locked || loading) return;
                markDirty(false);
                setPlacement((p) => ({ ...p, cx: 0, cy: 0 }));
              }}
              className={
                "block w-full touch-none " +
                (locked || loading
                  ? "cursor-default"
                  : dragging
                    ? "cursor-grabbing"
                    : "cursor-grab")
              }
            />
            {/* Hardware 1136x160 safe zone boundary */}
            <div
              aria-hidden
              className={
                "pointer-events-none absolute border border-dashed transition-colors duration-150 " +
                (outOfBounds
                  ? "border-live-ink/80"
                  : dragging
                    ? "border-live-ink/60"
                    : "border-hair/80 group-hover/stage:border-muted/50")
              }
              style={{
                left: `${(SAFE_X / STAGE_W) * 100}%`,
                top: `${(SAFE_Y / STAGE_H) * 100}%`,
                width: `${(W / STAGE_W) * 100}%`,
                height: `${(H / STAGE_H) * 100}%`,
              }}
            >
              <span
                className={
                  "absolute -top-6 left-0 whitespace-nowrap text-xs transition-colors duration-150 " +
                  (outOfBounds ? "font-semibold text-live-ink" : "text-muted/80")
                }
              >
                {outOfBounds
                  ? "虚线框外开机不会显示"
                  : "有效显示区 · 1136 × 160（仅框内显示）"}
              </span>
            </div>
            {/* Center snap guides shown only while snapped during drag */}
            {dragging && snapped.x && (
              <div
                aria-hidden
                className="pointer-events-none absolute inset-y-0 left-1/2 w-px bg-live-ink/75"
              />
            )}
            {dragging && snapped.y && (
              <div
                aria-hidden
                className="pointer-events-none absolute inset-x-0 top-1/2 h-px bg-live-ink/75"
              />
            )}
            {/* Layer bounding box + 4 corner resize handles (prominent bottom-right drag handle) */}
            {!locked && !loading && overlayBox && (
              <div
                className={
                  "pointer-events-none absolute border transition-opacity duration-150 " +
                  (dragging || selected
                    ? "border-live-ink opacity-100"
                    : "border-live-ink/60 opacity-0 group-hover/stage:opacity-100")
                }
                style={overlayBox}
              >
                {(
                  [
                    {
                      corner: "nw" as const,
                      pos: "-left-1.5 -top-1.5 size-3 cursor-nwse-resize",
                    },
                    {
                      corner: "ne" as const,
                      pos: "-right-1.5 -top-1.5 size-3 cursor-nesw-resize",
                    },
                    {
                      corner: "sw" as const,
                      pos: "-left-1.5 -bottom-1.5 size-3 cursor-nesw-resize",
                    },
                    {
                      corner: "se" as const,
                      pos: "-right-2 -bottom-2 size-4 cursor-nwse-resize",
                    },
                  ] as const
                ).map(({ corner, pos }) => (
                  <button
                    key={corner}
                    type="button"
                    aria-label="拖动角点缩放图案"
                    onPointerDown={(e) => startResize(corner, e)}
                    className={`pointer-events-auto absolute touch-none border-2 border-live bg-band ${pos}`}
                  />
                ))}
              </div>
            )}
            {fileDragOver && (
              <div className="pointer-events-none absolute inset-0 grid place-items-center bg-bg/80">
                <p className="border border-live-ink bg-panel px-4 py-2 text-sm font-bold text-ink">
                  松开以放入图片
                </p>
              </div>
            )}
          </>
        ) : (
          <div
            ref={zoomWrapRef}
            className="overflow-x-auto"
            tabIndex={0}
            aria-label="1 比 1 原尺寸，可横向滚动"
          >
            <div style={{ width: W }}>
              <canvas
                ref={zoomCanvasRef}
                width={W}
                height={H}
                aria-label="开机图 1 比 1 预览"
                className="block w-full"
              />
            </div>
          </div>
        )}
        {loading && (
          <p
            role="status"
            className="pointer-events-none absolute inset-x-4 text-center text-sm text-ink"
          >
            正在读取图片…
          </p>
        )}
        {!loading && encoding && !dragging && (
          <span
            aria-live="polite"
            className="pointer-events-none absolute right-3 top-2 font-mono text-xs text-muted"
          >
            正在同步硬件编码…
          </span>
        )}
      </div>

      {full && !locked && (
        <p className="mt-2 text-xs text-muted">
          拖入图片 · 按住移动 · 拉角点缩放 · 双击居中
        </p>
      )}

      {error && (
        <p
          role="alert"
          className="mt-3 border-l-2 border-ink pl-3 text-sm leading-6 text-ink"
        >
          {error}
        </p>
      )}

      <fieldset
        disabled={locked || loading}
        className="mt-4 grid min-w-0 gap-4 disabled:opacity-60"
      >
        <div className="flex flex-wrap items-center gap-3">
          <input
            type="file"
            ref={picker}
            hidden
            accept="image/png,image/jpeg,image/webp"
            aria-label="选择 Logo 文件"
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (file) void choose(file);
            }}
          />
          <button
            type="button"
            onClick={() => picker.current?.click()}
            className="flex min-h-11 items-center gap-2 border border-muted px-4 text-sm font-bold text-ink transition-colors duration-150 hover:border-ink"
          >
            <ImagePlus size={18} />
            选择图片
          </button>
          {"image" in source ? (
            <>
              <span className="min-w-0 flex-1 truncate text-sm text-muted">
                {source.name}
              </span>
              {!monochrome && (
                <div
                  className="inline-flex items-center gap-1"
                  role="group"
                  aria-label="图片色阶模式"
                >
                  {[
                    { name: "多阶绿", value: false },
                    { name: "纯色绿", value: true },
                  ].map((mode) => {
                    const active = solid === mode.value;
                    return (
                      <button
                        key={mode.name}
                        type="button"
                        aria-pressed={active}
                        onClick={() => {
                          if (!active) {
                            markDirty(false);
                            setSolid(mode.value);
                          }
                        }}
                        className={
                          "inline-flex min-h-11 items-center gap-2 border-b-2 px-3 text-sm font-semibold transition-colors duration-150 " +
                          (active
                            ? "border-live text-ink"
                            : "border-transparent text-muted hover:text-ink")
                        }
                      >
                        {mode.value ? (
                          <span
                            aria-hidden
                            className="inline-block size-2.5"
                            style={{ backgroundColor: "rgb(148 209 89)" }}
                          />
                        ) : (
                          <span aria-hidden className="inline-flex gap-0.5">
                            <span
                              className="inline-block h-2.5 w-1"
                              style={{ backgroundColor: "rgb(66 86 48)" }}
                            />
                            <span
                              className="inline-block h-2.5 w-1"
                              style={{ backgroundColor: "rgb(134 204 73)" }}
                            />
                            <span
                              className="inline-block h-2.5 w-1"
                              style={{ backgroundColor: "rgb(219 244 191)" }}
                            />
                          </span>
                        )}
                        {mode.name}
                      </button>
                    );
                  })}
                </div>
              )}
              <button
                type="button"
                onClick={() => {
                  markDirty(false);
                  setSolid(false);
                  setSource({ text: "FPV SUPER APP" });
                  setPlacement(initial);
                }}
                className="flex min-h-11 items-center gap-2 px-2 text-sm font-semibold text-live-ink hover:underline"
              >
                <Type size={16} />
                用文字
              </button>
            </>
          ) : (
            <label className="flex min-h-11 min-w-0 flex-1 items-center gap-2 border border-muted bg-panel px-3 focus-within:border-live-ink">
              <Type size={16} className="shrink-0 text-muted" />
              <input
                className="min-w-0 flex-1 bg-transparent outline-none"
                aria-label="开机文字"
                placeholder="输入呼号"
                maxLength={40}
                value={source.text}
                onChange={(e) => {
                  markDirty(true);
                  setSource({ text: e.target.value });
                }}
              />
            </label>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <label className="flex min-h-11 min-w-44 flex-1 items-center gap-3 text-sm">
            <span className="shrink-0 text-muted">大小</span>
            <input
              className="min-h-8 flex-1 accent-live"
              type="range"
              min={MIN_SCALE}
              max={MAX_SCALE}
              value={placement.scale}
              onPointerDown={() => {
                markDirty(false);
                setSelected(true);
                setDragging(true);
              }}
              onPointerUp={() => setDragging(false)}
              onPointerCancel={() => setDragging(false)}
              onChange={(e) => {
                const nextScale = Number(e.target.value);
                if (!dragging) markDirty(false);
                const next = { ...placement, scale: nextScale };
                setPlacement(next);
                if (metrics) paintStage(null, source, metrics, next, dragging);
              }}
            />
            <span className="w-11 text-right font-mono text-xs tabular-nums text-ink">
              {placement.scale}%
            </span>
          </label>
          <button
            type="button"
            onClick={() => {
              markDirty(false);
              setSelected(true);
              setPlacement({ scale: 100, cx: 0, cy: 0 });
            }}
            className="inline-flex min-h-11 items-center gap-1.5 px-2 text-sm font-semibold text-live-ink hover:underline"
          >
            <Maximize size={15} />
            铺满有效区
          </button>
          {offCenter && (
            <button
              type="button"
              onClick={() => {
                markDirty(false);
                setSelected(true);
                setPlacement((p) => ({ ...p, cx: 0, cy: 0 }));
              }}
              className="inline-flex min-h-11 items-center gap-1.5 px-2 text-sm font-semibold text-live-ink hover:underline"
            >
              <RotateCcw size={15} />
              居中
            </button>
          )}
        </div>
      </fieldset>
    </section>
  );
}
