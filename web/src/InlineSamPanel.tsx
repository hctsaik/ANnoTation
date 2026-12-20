import { useEffect, useRef, useState, type PointerEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { mergeSamMask, type SamStroke } from "./maskEditing";
import { encodeMask, tintMask, type DisplayMask } from "./maskBitmap";
import type { SamPrompt, SamCapabilities, SamPoint } from "./api";

export type SamMode = "box" | "fg" | "bg" | "seed" | "paint" | "erase";

type Props = {
  capabilities: SamCapabilities | null;
  target: string;
  hasMask?: boolean;
  onStart: (mode: SamMode) => void;
  onClose: () => void;
  children?: ReactNode;
  pending?: boolean;
  allPoints?: boolean;
  mode?: SamMode;
};

export function InlineSamPanel({ capabilities, target, hasMask, onStart, onClose, children, pending, allPoints, mode }: Props) {
  return <section className="inline-sam-panel" aria-label="SAM 遮罩">
    <header><strong>SAM</strong><span>{target}</span>
      <button type="button" aria-label="關閉 SAM" onClick={onClose}>×</button>
    </header>
    {!capabilities ? <span role="status">正在檢查本機模型…</span> : <>
      <div className="sam-actions">
        <button type="button" aria-pressed={mode === "box"} disabled={pending || !capabilities.box} onClick={() => onStart("box")}>框提示</button>
        <button type="button" aria-pressed={mode === "fg"} disabled={pending || !capabilities.points} onClick={() => onStart("fg")}>前景點</button>
        {capabilities.points && <button type="button" aria-pressed={mode === "bg"} disabled={pending || !allPoints} onClick={() => onStart("bg")}>背景點</button>}
        <button type="button" disabled={pending || !capabilities.mask_prompt || !hasMask}
          title={hasMask ? undefined : "請先選取已儲存的遮罩"} onClick={() => onStart("seed")}>修正既有遮罩</button>
      </div>
      {children}
      {capabilities.reasons.map((reason, index) => <small key={index}>{reason}</small>)}
      {!capabilities.box && !capabilities.points && <p>仍可手動畫框、畫遮罩，或在已連接時送到 Segmentation。</p>}
      {capabilities.points && <small>無框時請先點前景，模型會使用全圖範圍。若選取範圍太大，可改用框提示。</small>}
    </>}
  </section>;
}

type Input = Pick<SamPrompt, "roi_xyxy" | "points" | "seed_shape_index">;
type Box = NonNullable<SamPrompt["roi_xyxy"]>;
type Pixel = { x: number; y: number };
export type SamConnection = {
  prepare: () => Promise<SamCapabilities>;
  lvBatch?: boolean;
  lvDetection?: boolean;
  renewFolder?: () => Promise<SamCapabilities | undefined>;
  external?: () => void;
  confirmStart?: () => boolean;
  validate?: () => Promise<boolean>;
  predict: (input: Input) => Promise<DisplayMask>;
  cancel: () => void;
};
export type SamTarget = { id?: string; index: number; label: string; bounds?: Box; seed?: boolean };

export function SamInteraction({ connection, target, width, height, host, close, accept }: {
  accept: (mask: DisplayMask, encoded: string) => boolean;
  connection: SamConnection; target: SamTarget; width: number; height: number; host: HTMLElement; close: () => void;
}) {
  const [caps, setCaps] = useState<SamCapabilities | null>(null);
  const [mode, setMode] = useState<SamMode>();
  const [input, setInput] = useState<Input>({ points: [] });
  const [pending, setPending] = useState(false);
  const [preview, setPreview] = useState<DisplayMask>();
  const [base, setBase] = useState<DisplayMask>();
  const [strokes, setStrokes] = useState<SamStroke[]>([]);
  const [diameter, setDiameter] = useState(8);
  const [path, setPath] = useState("");
  const [strokeError, setStrokeError] = useState("");
  const [error, setError] = useState("");
  const [rubber, setRubber] = useState<Box>();
  const drag = useRef<{ id: number; from: Pixel; stroke?: SamStroke } | null>(null);
  const generation = useRef(0);
  const accepting = useRef(false);
  const initial = useRef(connection);
  const layer = useRef<SVGSVGElement>(null);
  useEffect(() => {
    let live = true;
    Promise.resolve().then(() => live ? initial.current.prepare() : null).then(value => { if (live) setCaps(value); }, reason => {
      if (live) setCaps({ box: false, points: false, mask_prompt: false, reasons: [reason.message || "模型未就緒"] });
    });
    return () => { live = false; generation.current++; initial.current.cancel(); };
  }, []);
  async function renew() {
    const ticket = generation.current;
    setPending(true);
    setError("");
    try {
      const next = await initial.current.renewFolder?.();
      if (next && ticket === generation.current) setCaps(next);
    } catch (reason) {
      if (ticket === generation.current) setError(reason instanceof Error ? reason.message : "重新授權失敗。");
    } finally {
      if (ticket === generation.current) setPending(false);
    }
  }
  async function submit() {
    if (!preview || pending || accepting.current || drag.current || error || strokeError) return;
    accepting.current = true;
    const token = ++generation.current;
    setPending(true);
    try {
      const encoded = await encodeMask(preview);
      if (generation.current !== token) return;
      if (initial.current.validate && !await initial.current.validate()) throw new Error("原圖或標註已變更，請關閉 SAM 並重新載入。");
      if (generation.current !== token) return;
      if (!accept(preview, encoded)) throw new Error("物件已變更或鎖定，請關閉 SAM 並重新選取。");
      close();
    } catch (reason) {
      if (generation.current === token) setError(reason instanceof Error ? reason.message : "無法採納遮罩。");
    } finally {
      accepting.current = false;
      if (generation.current === token) setPending(false);
    }
  }
  useEffect(() => {
    function escape(event: KeyboardEvent) {
      if (event.isComposing || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
          document.querySelector('dialog[open], [aria-modal="true"]:not([hidden]):not(dialog)')) return;
      if (event.key === "Enter" && !(event.target instanceof Element && event.target.closest("input, textarea, select, [contenteditable=true]"))) {
        if (event.target instanceof HTMLElement && event.target.matches("button:focus-visible")) return;
        event.preventDefault();
        if (!event.repeat) void submit();
        return;
      }
      if (event.key !== "Escape" || event.repeat) return;
      event.preventDefault();
      close();
    }
    window.addEventListener("keydown", escape, true);
    return () => window.removeEventListener("keydown", escape, true);
  });

  function composite(source: DisplayMask, edits: SamStroke[], points: SamPoint[]) {
    const merged = mergeSamMask(source, width, height, edits, points);
    return merged === source ? source : tintMask(merged, source.color);
  }
  function edit(next: SamStroke[]) {
    if (!base) return;
    try {
      setPreview(composite(base, next, input.points));
      setStrokes(next);
      setStrokeError("");
    } catch (reason) {
      setStrokeError(reason instanceof Error ? reason.message : "筆畫無法套用。");
    }
  }

  async function request(next: Input) {
    setStrokeError("");
    setInput(next);
    setError("");
    const token = ++generation.current;
    const problem = next.points.findIndex((point, i, points) => points.slice(0, i).some(other =>
      other.x === point.x && other.y === point.y && other.kind !== point.kind));
    if (problem >= 0) return setError(`第 ${problem + 1} 點與先前的點矛盾，請移除最近一點。`);
    if (!next.roi_xyxy && !next.points.length && next.seed_shape_index === undefined) {
      setPreview(undefined);
      setBase(undefined);
      setMode("fg");
      return;
    }
    setPending(true);
    try {
      const result = await initial.current.predict(next);
      if (generation.current === token) {
        const checked = composite(result, strokes, next.points);
        setBase(result);
        setPreview(checked);
        layer.current?.focus({ preventScroll: true });
      }
    } catch (reason) {
      if (generation.current !== token) return;
      const message = reason instanceof Error ? reason.message : "";
      setError(message.includes("POINT_CONSTRAINT_VIOLATION")
        ? "遮罩不符合前景或背景提示，請移除最近一點再重試。" : message || "推論失敗，請重試。");
    } finally {
      if (generation.current === token) setPending(false);
    }
  }
  function start(next: SamMode) {
    setMode(next);
    if (next === "box" && target.bounds) void request({ points: [], roi_xyxy: target.bounds });
    if (next === "seed") void request({ points: [], seed_shape_index: target.index });
  }
  function position(e: PointerEvent<SVGSVGElement>) {
    const r = e.currentTarget.getBoundingClientRect();
    return { x: Math.max(0, Math.min(width, (e.clientX - r.left) * width / r.width)),
      y: Math.max(0, Math.min(height, (e.clientY - r.top) * height / r.height)) };
  }
  function box(a: Pixel, b: Pixel): Box {
    return [Math.floor(Math.min(a.x, b.x)), Math.floor(Math.min(a.y, b.y)),
      Math.ceil(Math.max(a.x, b.x)), Math.ceil(Math.max(a.y, b.y))];
  }
  const outline = rubber ?? input.roi_xyxy;
  const points = input.points;
  const title = target.id ? `取代第 ${target.index + 1} 個物件 · ${target.label}` : `新增 ${target.label}`;
  return <>
    {createPortal(<InlineSamPanel target={title} hasMask={target.seed} capabilities={caps} onClose={close} onStart={start}
      allPoints={!!points.length || !!input.roi_xyxy} pending={pending} mode={mode}>
      <div className="sam-actions">
        {!preview && caps && !caps.box && !caps.points && <>
          {initial.current.renewFolder && <button type="button" className="primary-button" disabled={pending}
            onClick={() => void renew()}>{initial.current.lvBatch ? "重試 LV 授權" : "重新授權"}</button>}
          {initial.current.external && <button type="button" disabled={pending}
            onClick={() => { initial.current.external?.(); close(); }}>改用 ↗ Segmentation</button>}
        </>}
        {pending ? <span role="status">模型處理中…</span> : preview ? <strong>候選預覽</strong>
          : mode === "box" ? <span>拖曳指定範圍</span> : null}
        {preview && !pending && <>
          {initial.current.lvDetection && <small>Annotation 保留遮罩，LV 讀取外接框。</small>}
          <button type="button" className="primary-button" disabled={!!error || !!strokeError} onClick={() => void submit()}>接受遮罩 ↵</button>
          <button type="button" disabled={!!error} aria-pressed={mode === "paint"} onClick={() => start("paint")}>補筆</button>
          <button type="button" disabled={!!error} aria-pressed={mode === "erase"} onClick={() => start("erase")}>擦除</button>
          {(mode === "paint" || mode === "erase") && <label>筆徑 {diameter}
            <input type="range" min="1" max="128" aria-label="SAM 筆徑" value={diameter}
              onChange={e => setDiameter(Number(e.target.value))} /></label>}
          <button type="button" disabled={!strokes.length} onClick={() => edit(strokes.slice(0, -1))}>復原筆畫</button>
        </>}
        {strokeError && <span role="alert">{strokeError}</span>}
        {!!points.length && <button type="button" disabled={pending}
          onClick={() => void request({ ...input, points: points.slice(0, -1) })}>移除最近一點</button>}
        {error && <><span role="alert">{error}</span>{(caps?.box || caps?.points) && <button type="button" onClick={() => void request(input)}>重試提示</button>}</>}
      </div>
    </InlineSamPanel>, host)}
    <svg ref={layer} tabIndex={-1} className="sam-prompt-layer" aria-label="SAM 提示畫布" viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none"
      onPointerDown={e => {
        if (!mode || pending || e.button !== 0 || drag.current) return;
        e.preventDefault();
        e.currentTarget.focus?.({ preventScroll: true });
        const from = position(e);
        if ((mode === "paint" || mode === "erase") && preview && !error) {
          drag.current = { id: e.pointerId, from, stroke: { mode, diameter, points: [from] } };
          setPath(`M${from.x} ${from.y}l0 0`);
          e.currentTarget.setPointerCapture?.(e.pointerId);
        } else if (mode === "box") {
          drag.current = { id: e.pointerId, from };
          e.currentTarget.setPointerCapture?.(e.pointerId);
        } else if ((mode === "fg" || mode === "bg") && !error) {
          if (points.length >= 64) return setError("最多 64 點，請移除最近一點。");
          const point: SamPoint = { kind: mode, x: Math.min(width - 1, Math.floor(from.x)), y: Math.min(height - 1, Math.floor(from.y)) };
          void request({ ...input, points: [...points, point] });
        }
      }}
      onPointerMove={e => {
        if (drag.current?.id !== e.pointerId) return;
        const p = position(e);
        if (drag.current.stroke) {
          drag.current.stroke.points.push(p);
          setPath(current => current + `L${p.x} ${p.y}`);
        } else setRubber(box(drag.current.from, p));
      }}
      onPointerCancel={() => { drag.current = null; setRubber(undefined); setPath(""); }}
      onPointerUp={e => {
        if (drag.current?.id !== e.pointerId) return;
        if (drag.current.stroke) {
          const stroke = drag.current.stroke;
          stroke.points.push(position(e));
          drag.current = null;
          setPath("");
          edit([...strokes, stroke]);
          return;
        }
        const roi = box(drag.current.from, position(e));
        drag.current = null;
        setRubber(undefined);
        if (roi[2] > roi[0] && roi[3] > roi[1]) void request({ roi_xyxy: roi, points: [] });
      }}>
      {preview && <image href={preview.href} x={preview.x} y={preview.y} width={preview.width} height={preview.height} opacity={.55} />}
      {path && <path d={path} stroke={mode === "erase" ? "#e35841" : "#29b887"} strokeWidth={diameter}
        strokeLinecap="round" strokeLinejoin="round" fill="none" opacity={.75} />}
      {outline && <rect x={outline[0]} y={outline[1]} width={outline[2]-outline[0]} height={outline[3]-outline[1]}
        fill="none" stroke="#3286fa" strokeDasharray="5 3" strokeWidth={2} vectorEffect="non-scaling-stroke" />}
      {points.map((point, i) => <circle key={i} cx={point.x + .5} cy={point.y + .5} r={Math.max(1, width / 130)}
        data-invalid={error && i === points.length - 1 ? true : undefined} stroke="white" strokeWidth={1.5}
        vectorEffect="non-scaling-stroke" fill={point.kind === "fg" ? "#048853" : "#db3b32"} />)}
    </svg>
  </>;
}
