import { useEffect, useRef, useState } from "react";
import { preferences, usePreference, usePreferenceProblem } from "./preferences";
import "./workbench-personalization.css";

const TOOLS_KEY = "annotation-workbench-tools";
const tools = {
  polygon: "多邊形", pan: "平移", shapes: "其他圖形", sam: "SAM 遮罩",
  segment: "Segmentation", mask: "遮罩筆刷", history: "復原與重做", zoom: "影像縮放",
};
type OptionalTool = keyof typeof tools;
const toolIds = Object.keys(tools) as OptionalTool[];

export function useToolbar() {
  const raw = usePreference(TOOLS_KEY);
  let hidden: OptionalTool[] = [];
  try {
    const value: unknown = JSON.parse(raw ?? "[]");
    if (Array.isArray(value)) hidden = toolIds.filter(id => value.includes(id));
  } catch { /* Retain access to every tool if the preference was damaged. */ }
  return (id: OptionalTool) => !hidden.includes(id);
}

function ToolbarSettings() {
  const visible = useToolbar();
  function save(hidden: OptionalTool[]) {
    preferences.setItem(TOOLS_KEY, JSON.stringify(hidden));
  }
  return <details className="personal-tools">
    <summary>自訂畫布工具列</summary>
    <div className="personal-presets">
      <button type="button" onClick={() => save(["polygon", "shapes", "sam", "segment", "mask"])}>精簡框選</button>
      <button type="button" onClick={() => save(["shapes", "pan"])}>分割標註</button>
      <button type="button" onClick={() => save([])}>全部顯示</button>
    </div>
    <div className="personal-tool-list">
      {toolIds.map(id => <label key={id}><input type="checkbox" checked={visible(id)}
        onChange={e => save(toolIds.filter(other => other === id ? !e.target.checked : !visible(other)))} />
        {tools[id]}</label>)}
    </div>
    <p>已啟用的工具會保留到切換為止。隱藏按鈕仍可用快捷鍵操作。模型工具需有對應服務。</p>
  </details>;
}

export function PreferenceNotice() {
  const problem = usePreferenceProblem();
  if (!problem) return null;
  return <div className="preference-problem" role="alert">
    <span>{problem}</span>
    {preferences.canRetry && <button type="button" onClick={() => void preferences.retry()}>重試</button>}
    <button type="button" aria-label="關閉工作台設定訊息" onClick={preferences.dismiss}>×</button>
  </div>;
}

// Count an image once per workspace session, even if autosave runs many times.
// Only the inspector subscribes to the clock; ticking must not re-render the canvas.
class WorkClock {
  readonly saved = new Set<string>();
  elapsed = 0;
  private previous = 0;
  private lastInput = 0;
  private engaged = false;

  tick = () => {
    if (!this.engaged) return;
    const now = performance.now();
    this.elapsed += Math.max(0, Math.min(this.lastInput + 60_000, now) - this.previous);
    this.previous = now;
  };
  pause = () => {
    this.tick();
    this.engaged = false;
  };
  input = () => {
    if (document.hidden || !document.hasFocus()) return;
    this.tick();
    this.engaged = true;
    this.previous = this.lastInput = performance.now();
  };
  record = (item: string) => {
    this.tick();
    this.saved.add(item);
  };
}

export function useWorkMetrics(manifestId: string, active: boolean, total: number, annotated: number) {
  const clocks = useRef(new Map<string, WorkClock>());
  if (!clocks.current.has(manifestId)) clocks.current.set(manifestId, new WorkClock());
  const clock = clocks.current.get(manifestId)!;
  useEffect(() => {
    if (!active || !manifestId) return;
    const events = ["pointerdown", "keydown", "wheel", "focus"] as const;
    for (const event of events) window.addEventListener(event, clock.input, { capture: true, passive: true });
    document.addEventListener("visibilitychange", clock.pause);
    window.addEventListener("blur", clock.pause);
    return () => {
      for (const event of events) window.removeEventListener(event, clock.input, true);
      document.removeEventListener("visibilitychange", clock.pause);
      window.removeEventListener("blur", clock.pause);
      clock.pause();
    };
  }, [clock, active, manifestId]);
  return { total, annotated, clock, record: clock.record };
}

function duration(ms: number) {
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return seconds + " 秒";
  if (seconds < 3600) return Math.floor(seconds / 60) + " 分 " + seconds % 60 + " 秒";
  return Math.floor(seconds / 3600) + " 時 " + Math.floor(seconds / 60) % 60 + " 分";
}

export function WorkbenchPersonalization({ metrics }: { metrics: ReturnType<typeof useWorkMetrics> }) {
  const { total, annotated, clock } = metrics;
  const [expanded, setExpanded] = useState(false);
  const [, refresh] = useState(0);
  useEffect(() => {
    if (!expanded) return;
    const tick = () => { clock.tick(); refresh(n => n + 1); };
    tick();
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [clock, expanded]);
  const remain = Math.max(0, total - annotated);
  const count = clock.saved.size;
  const measured = clock.elapsed >= 10000 && count >= 2;
  const done = total ? Math.floor(annotated * 100 / total) : 0;
  return <>
    <details className="personal-metrics" onToggle={e => setExpanded(e.currentTarget.open)}>
      <summary>標註效率 <span>已標註 {done}%</span></summary>
      <progress aria-label="資料集標註完成率" max={Math.max(total, 1)} value={annotated} />
      <dl>
        <div><dt>已標註</dt><dd>{annotated} / {total} 張</dd></div>
        <div><dt>待標註</dt><dd>{remain} 張</dd></div>
        <div><dt>本次已保存</dt><dd>{count} 張</dd></div>
        <div><dt>操作時間</dt><dd>{duration(clock.elapsed)}</dd></div>
        <div><dt>每分鐘保存</dt><dd>{measured ? (count * 60000 / clock.elapsed).toFixed(1) + " 張" : "—"}</dd></div>
        <div><dt>預估剩餘</dt><dd>{!remain ? "已完成" : measured ? "約 " + duration(remain * clock.elapsed / count) : "估算中"}</dd></div>
      </dl>
      <p>按本次工作台實際保存的不同圖片估算。離開視窗或閒置超過 1 分鐘會暫停計時。至少操作 10 秒且保存 2 張後顯示估算。</p>
    </details>
    <ToolbarSettings />
  </>;
}
