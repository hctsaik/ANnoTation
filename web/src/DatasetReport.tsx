import { CimSyncHistory } from "./CimSyncHistory";
import type { ExportHistoryEntry, ExportResult, Item, Manifest } from "./types";
import "./dataset-report.css";

function count(value: number) {
  return value.toLocaleString("zh-TW");
}

function time(value?: string) {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? value : date.toLocaleString("zh-TW");
}

function Distribution({ title, values }: { title: string; values: Record<string, number> }) {
  const rows = Object.entries(values).sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0], "zh-TW"));
  const max = Math.max(1, rows[0]?.[1] ?? 0);
  return <section className="report-distribution">
    <h3>{title}</h3>
    {rows.length > 0 ? <ul>{rows.map(([label, total]) => <li key={label}>
      <span title={label}>{label}</span><meter min={0} max={max} value={total} aria-label={label} /><strong>{count(total)}</strong>
    </li>)}</ul> : <p>沒有紀錄</p>}
  </section>;
}

type HistoryProps = { entries: readonly ExportHistoryEntry[]; busy: boolean; onReveal: (id: string) => void };

export function ExportHistory({ entries, busy, onReveal }: HistoryProps) {
  function row(item: ExportHistoryEntry) {
    return <li className="history-row" key={item.export_id}>
      <div><strong>{item.format}</strong><small>{count(item.item_count)} 張 · {time(item.created_at)}</small>
        {item.output_path && <small className="history-location" title={item.output_path}>{item.output_path}</small>}
      </div>
      {item.output_path && <button className="text-action" type="button" onClick={() => onReveal(item.export_id)}
        disabled={busy} aria-label={`開啟 ${item.format} 匯出位置`}>開啟</button>}
    </li>;
  }
  return <section className="export-history-list">
    <h3>最近匯出</h3>
    {entries.length === 0 ? <p>尚無匯出記錄</p> : <>
      <ul>{entries.slice(0, 5).map(row)}</ul>
      {entries.length > 5 && <details><summary>較早的匯出記錄（{count(entries.length - 5)} 筆）</summary>
        <ul>{entries.slice(5).map(row)}</ul>
      </details>}
    </>}
  </section>;
}

export function ExportReport({ result }: { result: ExportResult }) {
  return <div className="export-result-report">
    {result.split_counts && <dl className="report-metrics">{(["train", "val", "test"] as const).map((split) =>
      <div key={split}><dt>{split.toUpperCase()}</dt><dd>{count(result.split_counts?.[split] ?? 0)}</dd></div>
    )}</dl>}
    <div className="report-columns">
      <Distribution title="本次分類分布" values={result.classification_counts ?? {}} />
      <Distribution title="本次物件標籤分布" values={result.label_counts ?? {}} />
    </div>
    {result.handoff_delivered && <p role="status">這批 VisualLatent 交辦已標記為已交付。</p>}
  </div>;
}

export function DatasetReport({ items, manifestId, manifest, active, ...history }: HistoryProps & {
  items: readonly Item[]; manifestId: string; manifest?: Manifest; active: boolean;
}) {
  const classifications: Record<string, number> = Object.create(null);
  const labels: Record<string, number> = Object.create(null);
  const reviewers: Record<string, number> = Object.create(null);
  const reviews = { approved: 0, rejected: 0, pending: 0 };
  const rejected: Item[] = [];
  let lastAnnotation = "";
  let missing = 0, empty = 0, withObjects = 0, classified = 0, noClass = 0, objects = 0, min = Infinity, max = 0;
  for (const item of items) {
    const shapes = item.shape_count ?? item.shapes?.length ?? 0;
    if (item.classification) {
      classified++;
      classifications[item.classification] = (classifications[item.classification] ?? 0) + 1;
    }
    for (const shape of item.shapes ?? []) {
      if (shape.label) labels[shape.label] = (labels[shape.label] ?? 0) + 1;
    }
    reviews[item.review_status ?? "pending"]++;
    if (item.reviewer) reviewers[item.reviewer] = (reviewers[item.reviewer] ?? 0) + 1;
    if (item.review_status === "rejected" && item.review_comment?.trim()) rejected.push(item);
    if (item.annotation_modified_at && item.annotation_modified_at > lastAnnotation) lastAnnotation = item.annotation_modified_at;
    if (item.annotation_file_state === "missing") missing++;
    if (item.annotation_file_state === "empty") empty++;
    if (shapes > 0) {
      withObjects++;
      objects += shapes;
      min = Math.min(min, shapes);
      max = Math.max(max, shapes);
      if (!item.classification) noClass++;
    }
  }
  return <section className="dataset-report page-section" aria-labelledby="dataset-report-title">
    <header>
      <h1 id="dataset-report-title">資料集健康度</h1>
      {manifest && <p className="report-meta">{manifest.name}
        {manifest.created_at && <> · 建立於 <time dateTime={manifest.created_at}>{time(manifest.created_at)}</time></>}
      </p>}
    </header>
    <dl className="card report-metrics" aria-label="資料集進度">
      <div><dt>總圖數</dt><dd>{count(items.length)}</dd></div>
      <div><dt>含物件標注</dt><dd>{count(withObjects)} / {count(items.length)}
        {items.length > 0 && <progress value={withObjects} max={items.length} aria-label="標注完成度" />}
      </dd></div>
      <div><dt>已分類</dt><dd>{count(classified)} / {count(items.length)}
        {items.length > 0 && <progress value={classified} max={items.length} aria-label="分類完成度" />}
      </dd></div>
      <div><dt>匯出次數</dt><dd>{count(history.entries.length)}</dd></div>
    </dl>
    <div className="report-columns">
      <section className="card report-panel">
        <h2>標注統計</h2>
        <dl className="report-rows">
          <div><dt>最後標注時間</dt><dd>{time(lastAnnotation)}</dd></div>
          <div><dt>每張已標注影像的平均物件數</dt><dd>{withObjects ? (objects / withObjects).toFixed(1) : "—"}</dd></div>
          <div><dt>已標注影像的物件數範圍</dt><dd>{withObjects ? `${count(min)}–${count(max)}` : "—"}</dd></div>
          <div><dt>有物件但未分類</dt><dd>{count(noClass)}</dd></div>
          <div><dt>缺少標注檔</dt><dd>{count(missing)}</dd></div>
          <div><dt>空標注檔</dt><dd>{count(empty)}</dd></div>
        </dl>
        <Distribution title="物件標籤分布" values={labels} />
        <Distribution title="整圖分類分布" values={classifications} />
      </section>
      <section className="card report-panel" aria-labelledby="dataset-review-title">
        <h2 id="dataset-review-title">審核紀錄</h2>
        <dl className="report-rows" aria-label="審核狀態統計">
          <div><dt>核准</dt><dd>{count(reviews.approved)}</dd></div>
          <div><dt>退回</dt><dd>{count(reviews.rejected)}</dd></div>
          <div><dt>待審</dt><dd>{count(reviews.pending)}</dd></div>
        </dl>
        <Distribution title="依審核者統計" values={reviewers} />
        {rejected.length > 0 && <details><summary>退回備註（{count(rejected.length)} 筆）</summary>
          <ul className="report-notes">{rejected.map((item) => <li key={item.item_id}>
            <strong>{item.relative_folder ? `${item.relative_folder}/` : ""}{item.name}</strong>
            {item.reviewed_at && <> · <time dateTime={item.reviewed_at}>{time(item.reviewed_at)}</time></>}
            <p>{item.review_comment}</p>
          </li>)}</ul>
        </details>}
      </section>
    </div>
    <div className="card report-panel"><ExportHistory {...history} /></div>
    <CimSyncHistory manifestId={manifestId} active={active} summary />
  </section>;
}
