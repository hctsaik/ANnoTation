import { useEffect, useRef, useState } from "react";
import { api, request, type QualityRow } from "./api";
import type { PredictionSummary } from "./modelPreview";
import type { Item } from "./types";
import "./annotation-assistant.css";

type Props = {
  manifest: string;
  selected: string;
  detail: Awaited<ReturnType<typeof api.detail>> | null;
  items: readonly Item[];
  selectedIndex: number;
  lockedLabels: ReadonlySet<string>;
  active?: boolean;
  blocked: boolean;
  setBusy: (active: boolean) => void;
  onApplied: () => Promise<void>;
  navigate: (id: string) => void;
  onYolo: () => void;
};
type Proposal = { id: string; item_id: string; thumbnail: string; score: number; engine: string; provider?: string };
type Skip = { item_id: string; reason: string };
type Preview = { rows: Proposal[]; skipped: Skip[] };
const PAGE = 12;
const message = (reason: unknown) => reason instanceof Error ? reason.message : "無法完成操作，請重試。";

function check(manifest: string, ids: string[], run: string, signal: AbortSignal) {
  return api.qualityCheck(manifest, {
    item_ids: ids, rules: run ? ["geometry", "model"] : ["geometry"],
    params: { min_side_px: 3, overlap_iou: .9, ...(run ? { model_min_score: .5 } : {}) },
    ...(run ? { run_id: run } : {}),
  }, signal);
}

function QualitySummary({ manifest, selected, detail, items, blocked, active, navigate }: Props) {
  const [current, setCurrent] = useState<QualityRow>();
  const [runs, setRuns] = useState<PredictionSummary[]>([]);
  const [run, setRun] = useState("");
  const [report, setReport] = useState<QualityRow[]>([]);
  const [error, setError] = useState("");
  const [progress, setProgress] = useState("");
  const [open, setOpen] = useState(false);
  const job = useRef<AbortController | null>(null);
  const version = detail?.work_revision ?? detail?.revision;
  useEffect(() => {
    setCurrent(undefined);
    if (!active || blocked || !version || !selected) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void check(manifest, [selected], run, controller.signal).then(({ items }) => {
        if (!controller.signal.aborted) setCurrent(items[0]);
      }).catch(reason => { if (!controller.signal.aborted) setError(message(reason)); });
    }, 350);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [active, manifest, selected, version, blocked, run]);

  useEffect(() => {
    if (!open || !active) return;
    let live = true;
    void api.predictionRuns(manifest).then(({ runs }) => {
      if (live) setRuns(runs.filter(row => row.task === "detection"));
    }).catch(reason => { if (live) setError(message(reason)); });
    return () => { live = false; };
  }, [open, active, manifest]);

  const scope = JSON.stringify(items.map(i => i.item_id));
  useEffect(() => {
    setReport([]); setProgress(""); setError("");
    return () => job.current?.abort();
  }, [scope, manifest, run]);
  async function scan() {
    const controller = new AbortController();
    job.current?.abort();
    job.current = controller;
    setReport([]); setError("");
    const ids = items.map(i => i.item_id);
    try {
      for (let offset = 0; offset < ids.length; offset += 40) {
        setProgress(`正在檢查 ${offset} / ${ids.length}`);
        const batch = await check(manifest, ids.slice(offset, offset + 40), run, controller.signal);
        if (controller.signal.aborted) return;
        setReport(previous => [...previous, ...batch.items]);
      }
    } catch (reason) {
      if (!controller.signal.aborted) setError(message(reason));
    } finally {
      if (job.current === controller) { setProgress(""); job.current = null; }
    }
  }
  const flags = (row: QualityRow) => row.issues.filter(issue => !issue.dismissed);
  const affected = report.filter(row => flags(row).length);
  const incomplete = report.filter(row => row.status !== "complete");
  const names = new Map(items.map(item => [item.item_id, item.name]));
  const count = current ? flags(current).length : 0;
  return <details className="assistant-check" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>品質檢查 <span>{blocked ? "等待同步" : !current ? "準備中" : count ? `本圖 ${count} 項` :
      current.status !== "complete" ? "本圖檢查不完整" : "本圖未發現問題"}</span></summary>
    <div className="assistant-stack">
      <small>自動檢查已保存的圖形、越界、過小與重疊框。選擇偵測批次可比對漏標與類別差異。</small>
      <select aria-label="助手比對批次" value={run} disabled={!!progress} onChange={e => setRun(e.target.value)}>
        <option value="">僅檢查幾何</option>
        {runs.map(r => <option key={r.run_id} value={r.run_id}>{r.model_id} · {r.created_at} · {r.item_count} 張</option>)}
      </select>
      {run && <small>比較已對應類別且分數達 50% 的偵測框。</small>}
      {current && flags(current).map(i => <span key={i.issue_id} className="assistant-warning">
        {i.shape_indices.length ? `物件 ${i.shape_indices.map(n=>n+1).join("、")} · ` : ""}{i.message}</span>)}
      {current && Object.values(current.unavailable_rules).map((reason, n) => <small key={n}>{reason}</small>)}
      {progress ? <button type="button" onClick={() => job.current?.abort()}>{progress} · 停止</button> :
        <button type="button" disabled={blocked || !items.length} onClick={() => void scan()}>檢查篩選結果（{items.length} 張）</button>}
      {report.length > 0 && <>
        <small role="status">已檢查 {report.length} 張 · {affected.length} 張有疑問 · {incomplete.length} 張未完整檢查</small>
        <div className="assistant-findings">{report.filter(r=>flags(r).length || r.status !== "complete").map(row =>
          <button type="button" key={row.item_id} disabled={blocked} onClick={() => navigate(row.item_id)}>
            <b>{names.get(row.item_id)}</b>
            <span>{flags(row)[0]?.message ?? Object.values(row.unavailable_rules)[0] ?? "未完整檢查"}</span>
          </button>)}</div>
      </>}
      {error && <span role="alert">{error}</span>}
    </div>
  </details>;
}

export function AnnotationAssistant(props: Props) {
  const { manifest, selected, detail, selectedIndex, items, blocked, lockedLabels, setBusy, onApplied, onYolo } = props;
  const [choice, setChoice] = useState<number>();
  const [method, setMethod] = useState("template");
  const [page, setPage] = useState(0);
  const [preview, setPreview] = useState<Preview>();
  const [checked, setChecked] = useState<string[]>([]);
  const [confirming, setConfirming] = useState(false);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const [running, setRunning] = useState("");
  const rows = detail?.annotation.shapes ?? [];
  const boxes = rows.flatMap((shape, n) => shape.shape_type === "rectangle" && shape.label ? [n] : []);
  const index = choice !== undefined && boxes.includes(choice) ? choice :
    boxes.includes(selectedIndex) ? selectedIndex : boxes[0];
  const label = rows[index]?.label;
  const locked = !!label && lockedLabels.has(label);
  const candidates = items.filter(i => i.item_id !== selected && !i.has_annotation && !i.has_classification &&
    (!i.work_state || i.work_state === "unlabeled") && (!i.review_status || i.review_status === "pending"));
  const pages = Math.max(1, Math.ceil(candidates.length / PAGE));
  const visiblePage = Math.min(page, pages - 1);
  const targets = candidates.slice(visiblePage * PAGE, (visiblePage + 1) * PAGE).map(i => i.item_id);
  const names = new Map(items.map(item => [item.item_id, item.relative_folder ? item.relative_folder + "/" + item.name : item.name]));
  const disabled = blocked || !!running;
  const endpoint = "/api/manifests/" + encodeURIComponent(manifest) + "/assistant/";
  const post = <T,>(action: string, body: object) => request<T>(endpoint + action, {
    method: "POST", body: JSON.stringify(body),
  });
  const reset = () => { setPreview(undefined); setChecked([]); setConfirming(false); setError(""); };
  useEffect(() => { setChoice(undefined); setPage(0); }, [selected, selectedIndex]);
  useEffect(() => { reset(); setStatus(""); }, [selected, detail?.revision, method, index, page]);
  async function perform(title: string, action: () => Promise<void>) {
    if (disabled || locked) return;
    setRunning(title); setBusy(true); setError(""); setStatus("");
    try { await action(); }
    catch (reason) { setError(message(reason)); }
    finally { setRunning(""); setBusy(false); }
  }
  async function search() {
    if (!detail || !label || !targets.length) return;
    reset();
    const result = await post<Preview>("preview", { seed: selected, revision: detail.revision, index, targets, method });
    setPreview(result);
    setStatus(`找到 ${result.rows.length} 個候選，尚未寫入。`);
  }
  async function refine(row: Proposal) {
    setConfirming(false);
    const result = await post<Pick<Proposal, "id" | "thumbnail" | "provider">>("refine", { id: row.id });
    setPreview(old => old && ({ ...old, rows: old.rows.map(x=>x.id === row.id ? { ...x, ...result } : x) }));
    setChecked(ids => ids.filter(id => id !== row.id));
    setStatus("遮罩已產生，請檢查後重新勾選。");
  }
  async function apply() {
    if (!checked.length || !confirming) return;
    const result = await post<{ saved: string[]; skipped: Skip[] }>("apply", { ids: checked, confirmed: true });
    setConfirming(false); setChecked([]);
    setPreview(old => old && ({ rows: old.rows.filter(r => !checked.includes(r.id)), skipped: [...old.skipped, ...result.skipped] }));
    if (result.saved.length) await onApplied();
    setStatus(`已保存 ${result.saved.length} 張，略過 ${result.skipped.length} 張。`);
  }
  return <section className="annotation-assistant" aria-label="智慧助手">
    <header><strong>智慧助手</strong><button type="button" disabled={disabled} onClick={onYolo}>單張模型預覽</button></header>
    <QualitySummary {...props} />
    <div className="assistant-stack">
      <strong>以框找相似物件</strong>
      {boxes.length ? <>
        <select aria-label="範例物件" value={index} disabled={disabled} onChange={e=>setChoice(Number(e.target.value))}>
          {boxes.map(i=><option key={i} value={i}>物件 {i+1} · {rows[i].label}</option>)}
        </select>
        <select aria-label="搜尋方法" value={method} disabled={disabled} onChange={e => setMethod(e.target.value)}>
          <option value="template">本機範本搜尋</option>
          <option value="dino">DINOv2 排序 ＋ 範本定位</option>
          <option value="yolo">YOLO 同名類別偵測</option>
        </select>
        <small>{locked ? "請先解除類別鎖定。" : blocked ? "請先保存影像並完成目前操作。" :
          !candidates.length ? "目前篩選中沒有其他未標註影像。" :
          `只搜尋未標註影像（${candidates.length} 張），每張建議一個框。勾選並確認後才會寫入。`}</small>
        {pages > 1 && <div className="assistant-actions">
          <button type="button" disabled={disabled || !visiblePage} onClick={()=>setPage(visiblePage-1)}>上一批</button>
          <span>{visiblePage+1} / {pages}</span>
          <button type="button" disabled={disabled || visiblePage+1 >= pages} onClick={()=>setPage(visiblePage+1)}>下一批</button>
        </div>}
        <button type="button" className="assistant-main" disabled={disabled || locked || !targets.length}
          onClick={()=>void perform("正在搜尋相似物件…", search)}>尋找相似物件</button>
      </> : <small>先在本圖畫一個矩形並保存，再從其他未標註影像尋找相似物件。</small>}
      {(running || status) && <span role="status">{running || status}</span>}
      {error && <span role="alert">{error}</span>}
      {!!preview?.rows.length && <>
        <div className="assistant-actions">
          <button type="button" disabled={disabled || locked} onClick={()=>{
            setConfirming(false); setChecked(checked.length===preview.rows.length ? [] : preview.rows.map(x=>x.id));
          }}>{checked.length===preview.rows.length ? "清除勾選" : "勾選本批"}</button>
          <span>已選 {checked.length} / {preview.rows.length}</span>
        </div>
        <div className="assistant-candidates">
          {preview.rows.map(row => <article key={row.id} data-selected={checked.includes(row.id)}>
            <label>
              <img alt={`${label} ${row.provider ? "遮罩" : "方框"}候選`} src={"data:image/jpeg;base64,"+row.thumbnail}/>
              <span><input type="checkbox" disabled={disabled || locked} checked={checked.includes(row.id)}
                onChange={e=>{ setConfirming(false); setChecked(e.target.checked ? [...checked,row.id] : checked.filter(id=>id!==row.id)); }}/>
                {names.get(row.item_id) ?? row.item_id}</span>
            </label>
            <small>{row.engine} · {(row.score*100).toFixed(1)}%</small>
            {row.provider ? <b>SAM 遮罩候選</b> : <button type="button" disabled={disabled || locked}
              onClick={()=>void perform("正在產生遮罩…", ()=>refine(row))}>用 SAM 精修</button>}
          </article>)}
        </div>
        {confirming ? <div className="assistant-confirm">
          <strong>將「{label}」寫入 {checked.length} 張影像的 LabelMe 標註。已變更的影像會略過。</strong>
          <div className="assistant-actions">
            <button type="button" disabled={disabled} onClick={()=>setConfirming(false)}>取消</button>
            <button type="button" className="assistant-main" disabled={disabled || locked} onClick={()=>void perform("正在寫入…",apply)}>確認寫入</button>
          </div>
        </div> : <button type="button" className="assistant-main" disabled={disabled || locked || !checked.length}
          onClick={()=>setConfirming(true)}>套用已選（{checked.length}）</button>}
      </>}
      {!!preview?.skipped.length && <details><summary>已略過 {preview.skipped.length} 張</summary>
        {preview.skipped.map(r=><p key={r.item_id}>{names.get(r.item_id)} · {r.reason}</p>)}
      </details>}
    </div>
  </section>;
}
