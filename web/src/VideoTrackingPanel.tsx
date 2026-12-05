import { useEffect, useRef, useState, type FormEvent } from "react";
import { AnnotationCanvas } from "./AnnotationCanvas";
import { directoryDefaultPath, directoryName, directoryParams, useDirectoryPicker } from "./DirectoryPathField";
import { api, request } from "./api";
import { isDesktopHost, pickVideoFile, type DirectorySelection } from "./host";
import { rectangleToBox } from "./annotationModel";
import type { Annotation } from "./types";
import "./video-tracking.css";

type Task = { state: "idle" | "running" | "done" | "error"; progress: number; current_frame: number; total_frames: number; error?: string; native_error?: string };
type Session = {
  session_id: string; name: string; fps: number; width: number; height: number; total_frames: number;
  anchor_frame: number | null; labels: string[]; annotated_frames: number[]; manual_frames: number[];
  xany_frames: number[]; xany_active_frames?: number[]; xany_clip?: { active: boolean; frame_count: number };
  xany_clip_available?: boolean;
  xany_sync?: { conflict_frames: number[]; invalid_frames: number[]; revision: number };
  last_tracking?: { before_frames: number; after_frames: number } | null; task: Task;
};
type ClipSync = { session: Session; synced_frames: number[]; conflict_frames: number[]; invalid_frames: number[] };
type Frame = { jpeg: string; frame_index: number; frame_revision: string; annotation: Annotation };
type PlaybackDirection = -1 | 0 | 1;
type Engine = "optical-flow" | "dino-optical-flow";
type Format = "x-anylabeling" | "labelme" | "isat";

const route = (id = "") => `/api/videos${id ? `/${encodeURIComponent(id)}` : ""}`;
const post = (body: Record<string, unknown>) => ({ method: "POST", body: JSON.stringify(body) });
const errorMessage = (reason: unknown) => reason instanceof Error ? reason.message : "無法完成影片操作，請重試。";
const TRACKING_LIMIT_SECONDS = 60;
const FRAME_PAGE = 24;

function trackingConfidence(annotation: Annotation | undefined) {
  const scores = (annotation?.shapes ?? []).flatMap((shape) => {
    const legacy = typeof shape.description === "string" ? shape.description.match(/(?:^|\s)confidence=([^\s]+)/)?.[1] : undefined;
    const score = shape.score ?? Number(legacy);
    return Number.isFinite(score) && score >= 0 && score <= 1 ? [score] : [];
  });
  return scores.length ? scores.reduce((sum, score) => sum + score, 0) / scores.length : null;
}

export function VideoTrackingPanel({ active = true, onDirtyChange, requestedSessionId }: {
  active?: boolean;
  onDirtyChange?: (dirty: boolean) => void;
  requestedSessionId?: string;
} = {}) {
  const [videoPath, setVideoPath] = useState("");
  const [localVideoPicker, setLocalVideoPicker] = useState(false);
  const [choosingVideo, setChoosingVideo] = useState(false);
  const [labelInput, setLabelInput] = useState("");
  const [sessions, setSessions] = useState<Session[]>([]);
  const [session, setSession] = useState<Session | null>(null);
  const [index, setIndex] = useState(0);
  const [seekIndex, setSeekIndex] = useState("1");
  const [playback, setPlayback] = useState<PlaybackDirection>(0);
  const [annotatedPlayback, setAnnotatedPlayback] = useState(false);
  const [frame, setFrame] = useState<(Frame & { sessionId: string }) | null>(null);
  const [draft, setDraft] = useState<Annotation | null>(null);
  const [dirty, setDirty] = useState(false);
  const [loadingFrame, setLoadingFrame] = useState(false);
  const [revision, setRevision] = useState(0);
  const [geometryRevision, setGeometryRevision] = useState(0);
  const [pending, setPending] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [before, setBefore] = useState(0);
  const [after, setAfter] = useState(0);
  const [rangeUnit, setRangeUnit] = useState<"frames" | "seconds">("frames");
  const [engine, setEngine] = useState<Engine>("optical-flow");
  const [dinoFolder, setDinoPath] = useState<DirectorySelection>("");
  const dinoPath = directoryName(dinoFolder);
  const [autoXanyClip, setAutoXanyClip] = useState(Boolean(requestedSessionId));
  const [format, setFormat] = useState<Format>("x-anylabeling");
  const [outputFolder, setOutputDir] = useState<DirectorySelection>("");
  const outputDir = directoryName(outputFolder);
  const [resultsPage, setResultsPage] = useState(0);
  const operation = useRef(false);
  const nativeFocus = useRef<"frame" | "clip" | null>(null);
  const requestedSession = useRef(requestedSessionId);
  const openedSessionRequest = useRef("");
  requestedSession.current = requestedSessionId;

  const sessionId = session?.session_id ?? "";
  const running = session?.task.state === "running";
  const playing = playback !== 0;
  const totalFrames = session?.total_frames ?? 1;
  const fps = session?.fps ?? 1;
  const ready = Boolean(frame && frame.sessionId === sessionId && frame.frame_index === index && draft);
  const manual = session?.manual_frames.includes(index) ?? false;
  const xanyReady = session?.xany_frames?.includes(index) ?? false;
  const clipReady = Boolean(session?.xany_clip?.frame_count);
  const clipActive = session?.xany_clip?.active ?? false;
  const nativeActive = clipActive || Boolean(session?.xany_active_frames?.length);
  const syncConflicts = session?.xany_sync?.conflict_frames ?? [];
  const syncInvalid = session?.xany_sync?.invalid_frames ?? [];
  const syncBlocked = Boolean(syncConflicts.length || syncInvalid.length);
  const nativeRevision = session?.xany_sync?.revision ?? 0;
  const activeBoxes = draft?.shapes.filter(rectangleToBox).length ?? 0;
  const inSeconds = rangeUnit === "seconds";
  const rangeLimit = inSeconds ? TRACKING_LIMIT_SECONDS : Math.floor(fps * TRACKING_LIMIT_SECONDS);
  const preceding = Math.min(index, inSeconds ? Math.floor(before * fps) : before);
  const following = Math.min(Math.max(0, totalFrames - index - 1), inSeconds ? Math.floor(after * fps) : after);
  const boundedRange = [before, after].every((value) => Number.isFinite(value) && (inSeconds || Number.isInteger(value)) && value >= 0 && value <= rangeLimit)
    && preceding + following > 0;
  const frameResults = session?.annotated_frames ?? [];
  const playResultsOnly = annotatedPlayback && frameResults.length > 0;
  const resultAtOrAfter = playResultsOnly ? frameResults.findIndex((value) => value >= index) : -1;
  const previousFrame = playResultsOnly
    ? frameResults[(resultAtOrAfter < 0 ? frameResults.length : resultAtOrAfter) - 1]
    : index > 0 ? index - 1 : undefined;
  const nextFrame = playResultsOnly
    ? frameResults[resultAtOrAfter < 0 ? -1 : resultAtOrAfter + Number(frameResults[resultAtOrAfter] === index)]
    : index + 1 < totalFrames ? index + 1 : undefined;
  const nextPlaybackFrame = playback === -1 ? previousFrame : nextFrame;
  const confidence = ready && !manual && !dirty ? trackingConfidence(frame?.annotation) : null;
  const resultPageCount = Math.max(1, Math.ceil(frameResults.length / FRAME_PAGE));
  const resultPage = Math.min(resultsPage, resultPageCount - 1);
  const desktopVideoPicker = isDesktopHost();
  const directoryPicker = useDirectoryPicker();

  function updateSession(value: Session) {
    setSession(value);
    setSessions((current) => current.some((row) => row.session_id === value.session_id)
      ? current.map((row) => row.session_id === value.session_id ? value : row) : [value, ...current]);
  }

  function activate(value: Session) {
    nativeFocus.current = null;
    setPlayback(0);
    setAnnotatedPlayback(false);
    updateSession(value);
    const start = value.anchor_frame ?? 0;
    showFrame(start);
    const saved = value.last_tracking;
    const beforeFrames = saved?.before_frames ?? Math.min(Math.floor(value.fps), start);
    const afterFrames = saved?.after_frames ?? Math.min(Math.floor(value.fps), value.total_frames - start - 1);
    setBefore(inSeconds ? beforeFrames / value.fps : beforeFrames);
    setAfter(inSeconds ? afterFrames / value.fps : afterFrames);
    setResultsPage(0);
    setRevision((current) => current + 1);
  }

  function showFrame(next: number) {
    setIndex(next);
    setSeekIndex(String(next + 1));
  }

  useEffect(() => {
    if (desktopVideoPicker) return;
    let current = true;
    void api.videoPickerAvailable().then((available) => {
      if (current) setLocalVideoPicker(available);
    }).catch(() => {});
    return () => { current = false; };
  }, [desktopVideoPicker]);

  useEffect(() => {
    const controller = new AbortController();
    request<{ sessions: Session[] }>(route(), { signal: controller.signal }).then(({ sessions: values }) => {
      if (controller.signal.aborted) return;
      setSessions(values);
      if (!requestedSession.current && values.length && !operation.current) activate(values[0]);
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
    }).catch((reason: unknown) => {
      if (controller.signal.aborted) return;
      setPlayback(0);
      setError(errorMessage(reason));
    }).finally(() => {
      if (!controller.signal.aborted) setLoadingFrame(false);
    });
    return () => controller.abort();
  }, [index, revision, sessionId]);

  useEffect(() => {
    if (!playback) return;
    if (!active || running || dirty || nextPlaybackFrame === undefined) {
      setPlayback(0);
      return;
    }
    if (!ready || pending) return;
    const timer = window.setTimeout(() => {
      if (!operation.current) showFrame(nextPlaybackFrame);
    }, Math.max(40, 1000 / fps));
    return () => window.clearTimeout(timer);
  }, [active, dirty, fps, nextPlaybackFrame, pending, playback, ready, running]);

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

  useEffect(() => {
    if (!nativeActive || !sessionId || !active || dirty || pending || playing || running) return;
    const controller = new AbortController();
    async function refreshNativeStatus() {
      try {
        const value = await request<Session>(route(sessionId), { signal: controller.signal });
        if (controller.signal.aborted || operation.current) return;
        updateSession(value);
        if ((value.xany_sync?.revision ?? 0) !== nativeRevision) setRevision((current) => current + 1);
      } catch {
        // The next refresh or an explicit sync will retry reading the service.
      }
    }
    const timer = window.setInterval(() => void refreshNativeStatus(), 1000);
    return () => { controller.abort(); window.clearInterval(timer); };
  }, [active, dirty, nativeActive, nativeRevision, pending, playing, running, sessionId]);

  useEffect(() => { onDirtyChange?.(dirty); }, [dirty, onDirtyChange]);
  useEffect(() => () => { onDirtyChange?.(false); }, [onDirtyChange]);
  useEffect(() => { setAutoXanyClip(Boolean(requestedSessionId)); }, [requestedSessionId]);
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
    const { frame_revision, ...value } = await request<Session & { frame_revision: string }>(`${route(sessionId)}/frames/${index}`, {
      method: "PUT", body: JSON.stringify({ shapes: draft.shapes, expected_revision: frame?.frame_revision }),
    });
    updateSession(value);
    setFrame((current) => current ? { ...current, frame_revision } : current);
    setDirty(false);
  }

  function discardDraft() {
    if (!window.confirm("放棄此影格未儲存的修改並重新載入？")) return;
    setDirty(false);
    setError("");
    setRevision((current) => current + 1);
  }

  async function importVideo(event: FormEvent) {
    event.preventDefault();
    setPlayback(0);
    await work("正在讀取影片…", async () => {
      await saveCurrent();
      const labels = labelInput.split(/\r?\n/).map((label) => label.trim()).filter(Boolean);
      const value = await request<Session>(route(), post({ video_path: videoPath.trim(), labels }));
      activate(value);
      setVideoPath("");
      setNotice(`已開啟 ${value.name}`);
    });
  }

  function changeSession(id: string, reload = false) {
    if (!id || (!reload && id === sessionId)) return;
    setPlayback(0);
    void work("正在開啟工作區…", async () => {
      await saveCurrent();
      activate(await request<Session>(route(id)));
    });
  }

  useEffect(() => {
    if (!requestedSessionId) {
      openedSessionRequest.current = "";
      return;
    }
    if (!active || pending || openedSessionRequest.current === requestedSessionId) return;
    openedSessionRequest.current = requestedSessionId;
    changeSession(requestedSessionId, true);
  }, [active, pending, requestedSessionId]);

  function changeFrame(next: number) {
    if (operation.current) return;
    setPlayback(0);
    if (!session || !Number.isInteger(next) || next < 0 || next >= session.total_frames) {
      setError("影格編號超出影片範圍。");
      return;
    }
    if (next === index) return;
    if (!dirty) {
      showFrame(next);
      return;
    }
    void work("正在切換影格…", async () => {
      await saveCurrent();
      showFrame(next);
    });
  }

  function play(direction: -1 | 1) {
    if (operation.current) return;
    if (!dirty) {
      setPlayback(direction);
      return;
    }
    void work("正在儲存影格…", async () => {
      await saveCurrent();
      setPlayback(direction);
    });
  }

  function syncXany(automatic = false) {
    void work("正在同步 X-AnyLabeling 標注…", async () => {
      const result = await request<{ session: Session; updated: boolean }>(`${route(sessionId)}/frames/${index}/x-anylabeling`, post({ action: "sync" }));
      updateSession(result.session);
      if (result.updated || (result.session.xany_sync?.revision ?? 0) !== nativeRevision) {
        setRevision((current) => current + 1);
        setNotice(`已同步第 ${index + 1} 格的 X-AnyLabeling 標注。`);
      } else if (!automatic) {
        setNotice("目前沒有新的 X-AnyLabeling 標注。請在桌面程式儲存後再同步。");
      }
    });
  }

  useEffect(() => {
    if (!active || !ready || (!xanyReady && !clipReady) || dirty || pending || playing || running) return;
    const syncOnFocus = () => {
      if (clipReady && (clipActive || nativeFocus.current === "clip" || !xanyReady)) syncXanyClip(true);
      else syncXany(true);
    };
    window.addEventListener("focus", syncOnFocus);
    return () => window.removeEventListener("focus", syncOnFocus);
  }, [active, clipActive, clipReady, dirty, index, pending, playing, ready, running, sessionId, xanyReady]);

  function openXany() {
    void work("正在開啟 X-AnyLabeling…", async () => {
      await saveCurrent();
      const result = await request<{ session: Session; opened: boolean }>(`${route(sessionId)}/frames/${index}/x-anylabeling`, post({ action: "open" }));
      nativeFocus.current = "frame";
      updateSession(result.session);
      setNotice(result.opened ? `第 ${index + 1} 格已在 X-AnyLabeling 開啟。儲存矩形框後回到這裡同步。` : `第 ${index + 1} 格的 X-AnyLabeling 視窗已開啟。`);
    });
  }

  function syncXanyClip(automatic = false) {
    void work("正在同步 X-AnyLabeling 片段…", async () => {
      const result = await request<ClipSync>(`${route(sessionId)}/x-anylabeling`, post({ action: "sync" }));
      updateSession(result.session);
      if (result.synced_frames.includes(index) || (result.session.xany_sync?.revision ?? 0) !== nativeRevision) setRevision((current) => current + 1);
      if (result.synced_frames.length) setNotice(`已同步 X-AnyLabeling 修正，共 ${result.synced_frames.length} 格。`);
      else if (!automatic) setNotice("目前沒有新的片段標注。請在 X-AnyLabeling 儲存後再同步。");
      const frameNumbers = (ids: number[]) => ids.map((id) => id + 1).join("、");
      const issues = [
        result.conflict_frames.length && `第 ${frameNumbers(result.conflict_frames)} 格在兩個工作區都已變更，請將兩邊的框調整一致後再同步。`,
        result.invalid_frames.length && `第 ${frameNumbers(result.invalid_frames)} 格無法匯入，請檢查標籤和矩形框後重新儲存。`,
      ].filter(Boolean);
      if (issues.length) setError(issues.join(" "));
    });
  }

  function openXanyClip() {
    void work("正在準備 X-AnyLabeling 片段…", async () => {
      await saveCurrent();
      const result = await request<{ session: Session; opened: boolean }>(`${route(sessionId)}/x-anylabeling`, post({ action: "open" }));
      nativeFocus.current = "clip";
      updateSession(result.session);
      setRevision((current) => current + 1);
      setNotice(result.opened ? `已在 X-AnyLabeling 開啟 ${result.session.xany_clip?.frame_count ?? 0} 格。儲存修正後回到這裡同步。` : "這段影片的 X-AnyLabeling 視窗已開啟。");
    });
  }

  async function pickPath(kind: "video" | "model" | "export") {
    if (kind === "video") setChoosingVideo(true);
    try {
      if (kind === "video") {
        const file = desktopVideoPicker ? await pickVideoFile(videoPath || undefined) : (await api.pickLocalVideo()).path;
        if (file) setVideoPath(file);
        return;
      }
      const chosen = await directoryPicker.pick(kind, directoryDefaultPath(kind === "model" ? dinoFolder : outputFolder));
      if (!chosen) return;
      if (kind === "model") setDinoPath(chosen);
      else setOutputDir(chosen);
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      if (kind === "video") setChoosingVideo(false);
    }
  }

  function changeRangeUnit(next: typeof rangeUnit) {
    if (next === rangeUnit) return;
    setBefore((value) => next === "seconds" ? value / fps : Math.floor(value * fps));
    setAfter((value) => next === "seconds" ? value / fps : Math.floor(value * fps));
    setRangeUnit(next);
  }

  function applyCoordinates(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!draft || !session) return;
    const fields = new FormData(event.currentTarget);
    const shapes = draft.shapes.map((shape, position) => {
      if (!rectangleToBox(shape)) return shape;
      const x1 = Number(fields.get(`x1-${position}`));
      const y1 = Number(fields.get(`y1-${position}`));
      const x2 = Number(fields.get(`x2-${position}`));
      const y2 = Number(fields.get(`y2-${position}`));
      return { ...shape, points: [[x1, y1], [x2, y2]] };
    });
    if (shapes.some((shape, position) => shape !== draft.shapes[position] && (
      shape.points[0][0] >= shape.points[1][0] || shape.points[0][1] >= shape.points[1][1]
    ))) {
      setError("左上角座標必須小於右下角座標。");
      return;
    }
    setError("");
    setDraft({ ...draft, shapes });
    setDirty(true);
    setGeometryRevision((current) => current + 1);
  }

  function track(reuse = false) {
    setPlayback(0);
    void work("正在啟動追蹤…", async () => {
      await saveCurrent();
      const range = inSeconds ? { before_seconds: before, after_seconds: after } : { before_frames: before, after_frames: after };
      const value = await request<Session>(`${route(sessionId)}/propagate`, post({
        anchor_frame: index, ...range, engine, reuse_tracking: reuse,
        open_xany_on_completion: autoXanyClip,
        ...(engine === "dino-optical-flow" && dinoPath.trim() ? directoryParams(dinoFolder, "dino_model_path", "dino_folder_grant_id") : {}),
      }));
      if (autoXanyClip) nativeFocus.current = "clip";
      updateSession(value);
      setResultsPage(0);
    });
  }

  function exportFrames(event: FormEvent) {
    event.preventDefault();
    setPlayback(0);
    void work("正在匯出影格…", async () => {
      await saveCurrent();
      const result = await request<{ annotation_count: number; folder_name: string }>(
        `${route(sessionId)}/exports`, post({ format, ...directoryParams(outputFolder, "output_dir", "output_grant_id") }),
      );
      setNotice(`已匯出 ${result.annotation_count} 格至「${result.folder_name}」。`);
    });
  }

  return <section className="video-workflow" aria-label="影片追蹤">
    <div className="video-heading"><div><h2>影片追蹤</h2><p>標記一格影像，將框選追蹤到附近的影格。</p></div></div>
    <div className="card video-source">
      <form onSubmit={importVideo} className="video-form">
        <label>本機影片路徑<input value={videoPath} onChange={(event) => setVideoPath(event.target.value)} placeholder="貼上 MP4、MOV、AVI 等本機絕對路徑" required /></label>
        {(desktopVideoPicker || localVideoPicker) && <button className="quiet-button" type="button" disabled={Boolean(pending) || choosingVideo} onClick={() => void pickPath("video")}>{choosingVideo ? "等待選擇影片…" : "選擇影片…"}</button>}
        <details className="video-source-labels"><summary>設定標籤</summary><label>影片框選標籤<textarea rows={3} value={labelInput} onChange={(event) => setLabelInput(event.target.value)} placeholder="每行一個標籤" /></label></details>
        <button className="primary-button" disabled={!videoPath.trim() || Boolean(pending)} type="submit">開啟影片</button>
      </form>
      {sessions.length > 0 && <label className="video-sessions">影片工作區<select value={sessionId} disabled={Boolean(pending)} onChange={(event) => changeSession(event.target.value)}>
        {sessions.map((entry) => <option key={entry.session_id} value={entry.session_id}>{entry.name} · {entry.total_frames} 格</option>)}
      </select></label>}
    </div>
    {error && <p className="video-error" role="alert">{error}</p>}
    {syncBlocked && <div className="video-error" role="alert">
      {syncConflicts.length > 0 && <p>第 {syncConflicts.map((value) => value + 1).join("、")} 格在 React 與 X-AnyLabeling 都有變更。請將兩邊的框調整一致，再同步。</p>}
      {syncInvalid.length > 0 && <p>第 {syncInvalid.map((value) => value + 1).join("、")} 格的 X-AnyLabeling 標注無法讀取。請在原生工具中檢查並重新儲存。</p>}
    </div>}
    {(pending || notice) && <p className="video-status" role="status">{pending || notice}</p>}

    {session && <><div className="video-grid">
      <section className="card video-editor" aria-label="影片影格畫布">
        <header className="video-editor-heading"><div><h3>{session.name}</h3><p>{session.width} × {session.height} · {session.fps.toFixed(2)} fps · {session.total_frames} 格</p></div><span>{(index / session.fps).toFixed(2)} 秒</span></header>
        <div className="video-frame-navigation"><div className="video-transport" role="group" aria-label="影格播放控制">
          <button className="quiet-button" aria-pressed={playback === -1} disabled={(!ready && !playing) || previousFrame === undefined || running || Boolean(pending)} onClick={() => play(-1)} type="button">反向播放</button>
          <button className="quiet-button" disabled={previousFrame === undefined || Boolean(pending)} onClick={() => { if (previousFrame !== undefined) changeFrame(previousFrame); }} type="button">上一格</button>
          <button className="quiet-button" disabled={!playing} onClick={() => setPlayback(0)} type="button">暫停播放</button>
          <button className="quiet-button" disabled={nextFrame === undefined || Boolean(pending)} onClick={() => { if (nextFrame !== undefined) changeFrame(nextFrame); }} type="button">下一格</button>
          <button className="quiet-button" aria-pressed={playback === 1} disabled={(!ready && !playing) || nextFrame === undefined || running || Boolean(pending)} onClick={() => play(1)} type="button">正向播放</button>
        </div>
          {frameResults.length > 0 && <label className="video-playback-scope">播放範圍<select value={playResultsOnly ? "annotated" : "all"}
            disabled={running || Boolean(pending)} onChange={(event) => {
              setPlayback(0);
              setAnnotatedPlayback(event.target.value === "annotated");
            }}><option value="all">全部影格</option><option value="annotated">已標注影格</option></select></label>}
          <form onSubmit={(event) => { event.preventDefault(); changeFrame(Number(seekIndex) - 1); }}><label>影格編號<input type="number" min={1} max={session.total_frames} required value={seekIndex} onChange={(event) => setSeekIndex(event.target.value)} /></label><button className="quiet-button" disabled={Boolean(pending)} type="submit">前往</button></form>
          <input className="video-timeline" type="range" aria-label="影片時間軸" aria-valuetext={`第 ${index + 1} 格，共 ${totalFrames} 格`} min={1} max={totalFrames} value={index + 1} disabled={totalFrames < 2 || Boolean(pending)} onChange={(event) => changeFrame(Number(event.target.value) - 1)} />
        </div>
        {confidence !== null && <p className="video-frame-confidence">平均追蹤信心度 {(confidence * 100).toFixed(1)}%</p>}
        {ready && frame && draft ? <AnnotationCanvas key={`${sessionId}/${index}/${revision}/${geometryRevision}`} itemKey={`${sessionId}/${index}`} imageUrl={`data:image/jpeg;base64,${frame.jpeg}`} annotation={draft} labels={session.labels} readOnly={playing || running || Boolean(pending)} readOnlyMessage={playing ? "暫停播放後可編輯框選。" : running ? "請等追蹤完成後再編輯框選。" : "操作完成後可繼續編輯框選。"} onChange={(value) => { setDraft(value); setDirty(true); }} />
          : <p className="video-frame-placeholder" role="status">{loadingFrame ? "正在載入影格…" : "此影格目前無法預覽。"}</p>}
        {ready && draft && draft.shapes.some(rectangleToBox) && <details className="video-coordinate-editor">
          <summary>精確校正座標</summary>
          <form className="video-controls" onSubmit={applyCoordinates}>
            {draft.shapes.map((shape, position) => {
              const box = rectangleToBox(shape);
              if (!box) return null;
              const values = [
                ["x1", box.x, session.width], ["y1", box.y, session.height],
                ["x2", box.x + box.width, session.width], ["y2", box.y + box.height, session.height],
              ] as const;
              return <fieldset className="video-coordinate-box" key={position} disabled={playing || running || Boolean(pending)}>
                <legend>{position + 1}. {shape.label}</legend>
                {values.map(([coordinate, value, limit]) => <label key={`${coordinate}:${value}`}>{coordinate.toUpperCase()}
                  <input name={`${coordinate}-${position}`} aria-label={`第 ${position + 1} 個框 ${coordinate}`} type="number" min={0} max={limit} step="any" defaultValue={value} required />
                </label>)}
              </fieldset>;
            })}
            <button className="secondary-button" type="submit" disabled={playing || running || Boolean(pending)}>套用座標到畫布</button>
          </form>
        </details>}
        <div className="video-frame-actions"><span aria-live="polite">{dirty ? "尚未儲存" : manual ? "人工影格" : frameResults.includes(index) ? "追蹤結果" : "未標注"}</span>
          <button className="secondary-button" disabled={!ready || !dirty || running || Boolean(pending)} onClick={() => void work("正在儲存影格…", async () => { await saveCurrent(); setNotice(`已儲存第 ${index + 1} 格。`); })} type="button">儲存影格</button>
          {dirty && <button className="quiet-button" disabled={Boolean(pending)} onClick={discardDraft} type="button">放棄修改並重新載入</button>}
          {ready && !manual && !dirty && activeBoxes > 0 && <button className="quiet-button" disabled={running || Boolean(pending)} onClick={() => void work("正在採用基準框…", async () => { await saveCurrent(true); setNotice(`已將第 ${index + 1} 格保存為人工影格。`); })} type="button">採用目前的框</button>}
          <button className="secondary-button" disabled={!ready || clipActive || playing || running || Boolean(pending)} onClick={openXany} type="button">X-AnyLabeling 標注</button>
          {xanyReady && <button className="quiet-button" disabled={!ready || dirty || playing || running || Boolean(pending)} onClick={() => syncXany()} type="button">同步 X-AnyLabeling 標注</button>}
        </div>
      </section>

      <aside className="video-sidebar"><section className="card video-card">
        <h3>從目前影格開始追蹤</h3>
        <p>基準第 {index + 1} 格{session.anchor_frame === index ? " · 上次基準" : ""}。</p>
        <form onSubmit={(event) => { event.preventDefault(); track(); }} className="video-controls">
          <label>追蹤範圍單位<select value={rangeUnit} onChange={(event) => changeRangeUnit(event.target.value as typeof rangeUnit)}><option value="frames">影格</option><option value="seconds">秒</option></select></label>
          <div className="video-range"><label>向前{inSeconds ? "秒數" : "格數"}<input type="number" min={0} max={rangeLimit} step={inSeconds ? "any" : 1} value={before} onChange={(event) => setBefore(Number(event.target.value))} /></label>
            <label>向後{inSeconds ? "秒數" : "格數"}<input type="number" min={0} max={rangeLimit} step={inSeconds ? "any" : 1} value={after} onChange={(event) => setAfter(Number(event.target.value))} /></label></div>
          <p>這次會追蹤前 {preceding} 格、後 {following} 格。每個方向最多 {TRACKING_LIMIT_SECONDS} 秒。</p>
          <label>追蹤引擎<select value={engine} onChange={(event) => setEngine(event.target.value as Engine)}><option value="optical-flow">光流（OpenCV）</option><option value="dino-optical-flow">DINOv2 輔助光流（本機模型）</option></select></label>
          {engine === "dino-optical-flow" && <><label>DINOv2 模型資料夾<input value={dinoPath} readOnly={typeof dinoFolder !== "string"} onChange={(event) => setDinoPath(event.target.value)} placeholder="留空使用本機快取" /></label>{directoryPicker.available && <button className="quiet-button" disabled={directoryPicker.pending || Boolean(pending)} onClick={() => void pickPath("model")} type="button">選擇模型資料夾…</button>}</>}
          <label className="video-checkbox"><input type="checkbox" checked={autoXanyClip} disabled={running || Boolean(pending)} onChange={(event) => setAutoXanyClip(event.target.checked)} />追蹤完成後以 X-AnyLabeling 開啟整段</label>
          <button className="primary-button" disabled={!ready || playing || !(manual || dirty) || !activeBoxes || !boundedRange || running || nativeActive || syncBlocked || Boolean(pending)} type="submit">開始追蹤</button>
          {session.last_tracking && <button className="secondary-button" disabled={!ready || playing || !(manual || dirty) || !activeBoxes || running || nativeActive || syncBlocked || Boolean(pending)} onClick={() => track(true)} type="button">從此影格沿用上次設定重新追蹤</button>}
          {!activeBoxes && <p>在畫布新增至少一個矩形框，再開始追蹤。</p>}
        </form>
        {running && <div className="video-progress" role="status"><span>追蹤中 · 已處理 {session.task.current_frame} / {session.task.total_frames} 格</span><progress aria-label="影片追蹤進度" max={1} value={session.task.progress} /></div>}
        {session.task.state === "done" && <p className="video-status" role="status">追蹤完成 · 已處理 {session.task.total_frames} 格。</p>}
        {session.task.state === "error" && <p className="video-error" role="alert">{session.task.error}</p>}
        {session.task.native_error && <p className="video-error" role="alert">{session.task.native_error}</p>}
      </section>

      {(session.task.state === "done" || clipReady) && <section className="card video-card">
        <h3>校正追蹤片段</h3>
        <div className="video-controls">
          {clipActive && <p>正在 X-AnyLabeling 開啟 {session.xany_clip?.frame_count} 格。儲存修正後回到這裡同步。</p>}
          <button className="secondary-button" disabled={!session.xany_clip_available || playing || Boolean(pending)} onClick={openXanyClip} type="button">在 X-AnyLabeling 開啟整段結果</button>
          {clipReady && <button className="quiet-button" disabled={running || dirty || playing || Boolean(pending)} onClick={() => syncXanyClip()} type="button">同步片段修正</button>}
        </div>
      </section>}

      <section className="card video-card"><h3>匯出影格標注</h3>
        <form onSubmit={exportFrames} className="video-controls">
          <label>影片標注匯出格式<select value={format} onChange={(event) => setFormat(event.target.value as Format)}><option value="x-anylabeling">X-AnyLabeling</option><option value="labelme">LabelMe</option><option value="isat">ISAT</option></select></label>
          <label>影片匯出資料夾<input required value={outputDir} readOnly={typeof outputFolder !== "string"} onChange={(event) => setOutputDir(event.target.value)} placeholder="貼上本機資料夾的絕對路徑" /></label>
          {directoryPicker.available && <button className="quiet-button" disabled={directoryPicker.pending || Boolean(pending)} onClick={() => void pickPath("export")} type="button">選擇輸出資料夾…</button>}
          <button className="secondary-button" disabled={(!frameResults.length && !dirty) || !outputDir.trim() || playing || running || nativeActive || syncBlocked || Boolean(pending)} type="submit">匯出標注與影格</button>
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
