import { useEffect, useRef, useState, type FormEvent } from "react";
import { AnnotationCanvas } from "./AnnotationCanvas";
import { request } from "./api";
import { pickDirectory, pickVideoFile, supportsNativeFolderPicker } from "./host";
import type { Annotation } from "./types";
import "./video-tracking.css";

type Task = { state: "idle" | "running" | "done" | "error"; progress: number; current_frame: number; total_frames: number; error?: string };
type Session = {
  session_id: string; name: string; fps: number; width: number; height: number; total_frames: number;
  anchor_frame: number | null; labels: string[]; annotated_frames: number[]; manual_frames: number[]; task: Task;
};
type Frame = { jpeg: string; frame_index: number; annotation: Annotation };
type Engine = "optical-flow" | "dino-optical-flow";
type Format = "x-anylabeling" | "labelme" | "isat";

const route = (id = "") => `/api/videos${id ? `/${encodeURIComponent(id)}` : ""}`;
const post = (body: Record<string, unknown>) => ({ method: "POST", body: JSON.stringify(body) });
const errorMessage = (reason: unknown) => reason instanceof Error ? reason.message : "無法完成影片操作，請重試。";
const FRAME_LIMIT = 120;
const FRAME_PAGE = 24;

export function VideoTrackingPanel({ onDirtyChange }: { onDirtyChange?: (dirty: boolean) => void } = {}) {
  const [videoPath, setVideoPath] = useState("");
  const [labelInput, setLabelInput] = useState("");
  const [sessions, setSessions] = useState<Session[]>([]);
  const [session, setSession] = useState<Session | null>(null);
  const [index, setIndex] = useState(0);
  const [seekIndex, setSeekIndex] = useState("1");
  const [frame, setFrame] = useState<(Frame & { sessionId: string }) | null>(null);
  const [draft, setDraft] = useState<Annotation | null>(null);
  const [dirty, setDirty] = useState(false);
  const [loadingFrame, setLoadingFrame] = useState(false);
  const [revision, setRevision] = useState(0);
  const [pending, setPending] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [before, setBefore] = useState(0);
  const [after, setAfter] = useState(0);
  const [engine, setEngine] = useState<Engine>("optical-flow");
  const [dinoPath, setDinoPath] = useState("");
  const [format, setFormat] = useState<Format>("x-anylabeling");
  const [outputDir, setOutputDir] = useState("");
  const [resultsPage, setResultsPage] = useState(0);
  const operation = useRef(false);

  const sessionId = session?.session_id ?? "";
  const running = session?.task.state === "running";
  const ready = Boolean(frame && frame.sessionId === sessionId && frame.frame_index === index && draft);
  const manual = session?.manual_frames.includes(index) ?? false;
  const activeBoxes = draft?.shapes.length ?? 0;
  const preceding = Math.min(index, before);
  const following = Math.min(Math.max(0, (session?.total_frames ?? 1) - index - 1), after);
  const boundedRange = Number.isInteger(before) && Number.isInteger(after) && before >= 0 && after >= 0 && before + after <= FRAME_LIMIT && preceding + following > 0;
  const frameResults = session?.annotated_frames ?? [];
  const resultPageCount = Math.max(1, Math.ceil(frameResults.length / FRAME_PAGE));
  const resultPage = Math.min(resultsPage, resultPageCount - 1);
  const pickers = supportsNativeFolderPicker();

  function updateSession(value: Session) {
    setSession(value);
    setSessions((current) => current.some((row) => row.session_id === value.session_id)
      ? current.map((row) => row.session_id === value.session_id ? value : row) : [value, ...current]);
  }

  function activate(value: Session) {
    updateSession(value);
    const start = value.anchor_frame ?? 0;
    setIndex(start);
    setSeekIndex(String(start + 1));
    setBefore(Math.min(12, start));
    setAfter(Math.min(12, value.total_frames - start - 1));
    setResultsPage(0);
    setRevision((current) => current + 1);
  }

  useEffect(() => {
    const controller = new AbortController();
    request<{ sessions: Session[] }>(route(), { signal: controller.signal }).then(({ sessions: values }) => {
      if (controller.signal.aborted) return;
      setSessions(values);
      if (values.length) activate(values[0]);
    }).catch((reason: unknown) => { if (!controller.signal.aborted) setError(errorMessage(reason)); });
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (!sessionId) return;
    const controller = new AbortController();
    setFrame(null);
    setDraft(null);
    setLoadingFrame(true);
    request<Frame>(`${route(sessionId)}/frames/${index}`, { signal: controller.signal }).then((value) => {
      if (controller.signal.aborted) return;
      setFrame({ ...value, sessionId });
      setDraft(value.annotation);
    }).catch((reason: unknown) => { if (!controller.signal.aborted) setError(errorMessage(reason)); }).finally(() => {
      if (!controller.signal.aborted) setLoadingFrame(false);
    });
    return () => controller.abort();
  }, [index, revision, sessionId]);

  useEffect(() => {
    if (!sessionId || !running) return;
    const controller = new AbortController();
    let timer: number | undefined;
    const check = async () => {
      try {
        const value = await request<Session>(route(sessionId), { signal: controller.signal });
        if (controller.signal.aborted) return;
        updateSession(value);
        if (value.task.state === "running") timer = window.setTimeout(check, 750);
        else setRevision((current) => current + 1);
      } catch (reason) {
        if (controller.signal.aborted) return;
        setError(errorMessage(reason));
        timer = window.setTimeout(check, 1500);
      }
    };
    timer = window.setTimeout(check, 350);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [running, sessionId]);

  useEffect(() => { onDirtyChange?.(dirty); }, [dirty, onDirtyChange]);
  useEffect(() => () => { onDirtyChange?.(false); }, [onDirtyChange]);
  useEffect(() => {
    if (!dirty) return;
    const beforeUnload = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", beforeUnload);
    return () => window.removeEventListener("beforeunload", beforeUnload);
  }, [dirty]);

  async function work(message: string, action: () => Promise<void>) {
    if (operation.current) return;
    operation.current = true;
    setError(""); setNotice(""); setPending(message);
    try { await action(); }
    catch (reason) { setError(errorMessage(reason)); }
    finally { setPending(""); operation.current = false; }
  }

  async function saveCurrent(adopt = false) {
    if (!dirty && !adopt) return;
    if (!sessionId || !draft || !ready) throw new Error("請等目前影格載入完成再儲存。");
    const value = await request<Session>(`${route(sessionId)}/frames/${index}`, {
      method: "PUT", body: JSON.stringify({ shapes: draft.shapes }),
    });
    updateSession(value);
    setDirty(false);
  }

  async function importVideo(event: FormEvent) {
    event.preventDefault();
    await work("正在讀取影片…", async () => {
      await saveCurrent();
      const labels = labelInput.split(/\r?\n/).map((label) => label.trim()).filter(Boolean);
      const value = await request<Session>(route(), post({ video_path: videoPath.trim(), labels }));
      activate(value);
      setVideoPath("");
      setNotice(`已開啟 ${value.name}`);
    });
  }

  function changeSession(id: string) {
    if (!id || id === sessionId) return;
    void work("正在開啟工作區…", async () => {
      await saveCurrent();
      activate(await request<Session>(route(id)));
    });
  }

  function changeFrame(next: number) {
    if (!session || !Number.isInteger(next) || next < 0 || next >= session.total_frames) {
      setError("影格編號超出影片範圍。");
      return;
    }
    if (next === index) return;
    void work("正在切換影格…", async () => {
      await saveCurrent();
      setIndex(next);
      setSeekIndex(String(next + 1));
    });
  }

  async function pickPath(kind: "video" | "model" | "export") {
    try {
      const chosen = await (kind === "video" ? pickVideoFile(videoPath || undefined) : pickDirectory((kind === "model" ? dinoPath : outputDir) || undefined));
      if (!chosen) return;
      if (kind === "video") setVideoPath(chosen);
      else if (kind === "model") setDinoPath(chosen);
      else setOutputDir(chosen);
    } catch (reason) {
      setError(errorMessage(reason));
    }
  }

  function track(event: FormEvent) {
    event.preventDefault();
    void work("正在啟動追蹤…", async () => {
      await saveCurrent();
      const value = await request<Session>(`${route(sessionId)}/propagate`, post({
        anchor_frame: index, before_frames: before, after_frames: after, engine,
        ...(engine === "dino-optical-flow" && dinoPath.trim() ? { dino_model_path: dinoPath.trim() } : {}),
      }));
      updateSession(value);
      setResultsPage(0);
    });
  }

  function exportFrames(event: FormEvent) {
    event.preventDefault();
    void work("正在匯出影格…", async () => {
      await saveCurrent();
      const result = await request<{ annotation_count: number; folder_name: string }>(`${route(sessionId)}/exports`, post({ format, output_dir: outputDir.trim() }));
      setNotice(`已匯出 ${result.annotation_count} 格至「${result.folder_name}」。`);
    });
  }

  return <section className="video-workflow" aria-label="影片追蹤">
    <div className="video-heading"><div><h2>影片追蹤</h2><p>標記一格影像，將框選追蹤到附近的影格。</p></div></div>
    <div className="card video-source">
      <form onSubmit={importVideo} className="video-form">
        <label>本機影片路徑<input value={videoPath} onChange={(event) => setVideoPath(event.target.value)} placeholder="貼上 MP4、MOV、AVI 等本機絕對路徑" required /></label>
        {pickers && <button className="quiet-button" type="button" disabled={Boolean(pending)} onClick={() => void pickPath("video")}>選擇影片…</button>}
        <details className="video-source-labels"><summary>設定標籤</summary><label>影片框選標籤<textarea rows={3} value={labelInput} onChange={(event) => setLabelInput(event.target.value)} placeholder="每行一個標籤" /></label></details>
        <button className="primary-button" disabled={!videoPath.trim() || Boolean(pending)} type="submit">開啟影片</button>
      </form>
      {sessions.length > 0 && <label className="video-sessions">影片工作區<select value={sessionId} disabled={Boolean(pending)} onChange={(event) => changeSession(event.target.value)}>
        {sessions.map((entry) => <option key={entry.session_id} value={entry.session_id}>{entry.name} · {entry.total_frames} 格</option>)}
      </select></label>}
    </div>
    {error && <p className="video-error" role="alert">{error}</p>}
    {(pending || notice) && <p className="video-status" role="status">{pending || notice}</p>}

    {session && <><div className="video-grid">
      <section className="card video-editor" aria-label="影片影格畫布">
        <header className="video-editor-heading"><div><h3>{session.name}</h3><p>{session.width} × {session.height} · {session.fps.toFixed(2)} fps · {session.total_frames} 格</p></div><span>{(index / session.fps).toFixed(2)} 秒</span></header>
        <div className="video-frame-navigation"><button className="quiet-button" disabled={index === 0 || Boolean(pending)} onClick={() => changeFrame(index - 1)} type="button">上一格</button>
          <form onSubmit={(event) => { event.preventDefault(); changeFrame(Number(seekIndex) - 1); }}><label>影格編號<input type="number" min={1} max={session.total_frames} required value={seekIndex} onChange={(event) => setSeekIndex(event.target.value)} /></label><button className="quiet-button" disabled={Boolean(pending)} type="submit">前往</button></form>
          <button className="quiet-button" disabled={index >= session.total_frames - 1 || Boolean(pending)} onClick={() => changeFrame(index + 1)} type="button">下一格</button></div>
        {ready && frame && draft ? <AnnotationCanvas key={`${sessionId}/${index}/${revision}`} itemKey={`${sessionId}/${index}`} imageUrl={`data:image/jpeg;base64,${frame.jpeg}`} annotation={draft} labels={session.labels} readOnly={running || Boolean(pending)} readOnlyMessage="請等追蹤完成後再編輯框選。" onChange={(value) => { setDraft(value); setDirty(true); }} />
          : <p className="video-frame-placeholder" role="status">{loadingFrame ? "正在載入影格…" : "此影格目前無法預覽。"}</p>}
        <div className="video-frame-actions"><span aria-live="polite">{dirty ? "尚未儲存" : manual ? "人工影格" : frameResults.includes(index) ? "追蹤結果" : "未標注"}</span>
          <button className="secondary-button" disabled={!ready || !dirty || running || Boolean(pending)} onClick={() => void work("正在儲存影格…", async () => { await saveCurrent(); setNotice(`已儲存第 ${index + 1} 格。`); })} type="button">儲存影格</button>
          {ready && !manual && !dirty && activeBoxes > 0 && <button className="quiet-button" disabled={running || Boolean(pending)} onClick={() => void work("正在採用基準框…", async () => { await saveCurrent(true); setNotice(`已將第 ${index + 1} 格保存為人工影格。`); })} type="button">採用目前的框</button>}
        </div>
      </section>

      <aside className="video-sidebar"><section className="card video-card">
        <h3>從目前影格開始追蹤</h3>
        <p>基準第 {index + 1} 格{session.anchor_frame === index ? " · 上次基準" : ""}。</p>
        <form onSubmit={track} className="video-controls">
          <div className="video-range"><label>向前格數<input type="number" min={0} max={FRAME_LIMIT} value={before} onChange={(event) => setBefore(Number(event.target.value))} /></label>
            <label>向後格數<input type="number" min={0} max={FRAME_LIMIT} value={after} onChange={(event) => setAfter(Number(event.target.value))} /></label></div>
          <p>這次會追蹤前 {preceding} 格、後 {following} 格。每批前後合計最多 {FRAME_LIMIT} 格。</p>
          <label>追蹤引擎<select value={engine} onChange={(event) => setEngine(event.target.value as Engine)}><option value="optical-flow">光流（OpenCV）</option><option value="dino-optical-flow">DINOv2 輔助光流（本機模型）</option></select></label>
          {engine === "dino-optical-flow" && <><label>DINOv2 模型資料夾<input value={dinoPath} onChange={(event) => setDinoPath(event.target.value)} placeholder="留空使用本機快取" /></label>{pickers && <button className="quiet-button" onClick={() => void pickPath("model")} type="button">選擇模型資料夾…</button>}</>}
          <button className="primary-button" disabled={!ready || !(manual || dirty) || !activeBoxes || !boundedRange || running || Boolean(pending)} type="submit">開始追蹤</button>
          {!activeBoxes && <p>在畫布新增至少一個框，再開始追蹤。</p>}
        </form>
        {running && <div className="video-progress" role="status"><span>追蹤中 · 已處理 {session.task.current_frame} / {session.task.total_frames} 格</span><progress aria-label="影片追蹤進度" max={1} value={session.task.progress} /></div>}
        {session.task.state === "done" && <p className="video-status" role="status">追蹤完成 · 已處理 {session.task.total_frames} 格。</p>}
        {session.task.state === "error" && <p className="video-error" role="alert">{session.task.error}</p>}
      </section>

      <section className="card video-card"><h3>匯出影格標注</h3>
        <form onSubmit={exportFrames} className="video-controls">
          <label>影片標注匯出格式<select value={format} onChange={(event) => setFormat(event.target.value as Format)}><option value="x-anylabeling">X-AnyLabeling</option><option value="labelme">LabelMe</option><option value="isat">ISAT</option></select></label>
          <label>影片匯出資料夾<input required value={outputDir} onChange={(event) => setOutputDir(event.target.value)} placeholder="貼上本機資料夾的絕對路徑" /></label>
          {pickers && <button className="quiet-button" onClick={() => void pickPath("export")} type="button">選擇輸出資料夾…</button>}
          <button className="secondary-button" disabled={(!frameResults.length && !dirty) || !outputDir.trim() || running || Boolean(pending)} type="submit">匯出標注與影格</button>
        </form>
      </section></aside>
    </div>
    {frameResults.length > 0 && <section className="card video-card video-results"><h3>已標注影格 · {frameResults.length} 格</h3>
      <div className="video-results-grid" aria-label="已標注影格">
        {frameResults.slice(resultPage * FRAME_PAGE, (resultPage + 1) * FRAME_PAGE).map((value) => <button key={value} className="quiet-button" type="button" disabled={Boolean(pending)} aria-current={value === index ? "true" : undefined} onClick={() => changeFrame(value)}>
          <strong>第 {value + 1} 格</strong><span>{session.manual_frames.includes(value) ? "人工" : "追蹤"}</span>
        </button>)}
      </div>
      {resultPageCount > 1 && <div className="video-result-pages"><button className="quiet-button" type="button" disabled={resultPage === 0} onClick={() => setResultsPage(resultPage - 1)}>上一組</button><span>{resultPage + 1} / {resultPageCount}</span><button className="quiet-button" type="button" disabled={resultPage >= resultPageCount - 1} onClick={() => setResultsPage(resultPage + 1)}>下一組</button></div>}
    </section>}</>}
  </section>;
}
