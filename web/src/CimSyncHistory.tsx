import { useEffect, useId, useState } from "react";
import { request } from "./api";
import "./cim-service.css";

export const CIM_STATUS_LABELS: Record<string, string> = {
  ok: "成功", done: "成功", success: "成功", succeeded: "成功", partial_fail: "部分失敗", failed: "失敗",
  fail: "失敗", error: "失敗", validation_error: "驗證未通過", pending: "處理中",
};

type Attempt = {
  attempt_id?: string;
  submit_id?: string;
  dataset_id?: string;
  service_url?: string;
  started_at?: string;
  status?: string;
  ok_count?: number;
  failed_count?: number;
  scope_count?: number;
  scope?: string;
  system_name?: string;
  data_type?: string;
  nt_account?: string;
  formats?: string[];
  error?: string;
  export_upload_status?: string;
};

export function displayCimTime(value?: string) {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? value : date.toLocaleString("zh-TW", { dateStyle: "medium", timeStyle: "short" });
}

export function CimStatus({ value }: { value?: string }) {
  const label = value ? CIM_STATUS_LABELS[value] ?? value : "—";
  return <span className="cim-status" data-status={label === "成功" ? "success" : /失敗|未通過/.test(label) ? "error" : undefined}>{label}</span>;
}

const SCOPE_LABELS: Record<string, string> = { full: "全部影像", partial: "有標注或分類的影像" };
const FORMAT_LABELS: Record<string, string> = { coco_json: "COCO JSON", yolo_txt: "YOLO TXT" };

function AttemptRow({ attempt }: { attempt: Attempt }) {
  const system = [attempt.system_name, attempt.data_type].filter(Boolean).join(" / ");
  return <li>
    <div className="cim-row-title"><strong>{attempt.dataset_id || attempt.submit_id || "同步紀錄"}</strong><CimStatus value={attempt.status} /></div>
    <small><time dateTime={attempt.started_at}>{displayCimTime(attempt.started_at)}</time>
      {attempt.ok_count != null && ` · ${attempt.ok_count} 張成功`}
      {attempt.failed_count != null && ` · ${attempt.failed_count} 張失敗`}
    </small>
    {(system || attempt.nt_account || attempt.scope || attempt.scope_count != null || Array.isArray(attempt.formats)) &&
      <dl className="cim-attempt-details">
        {system && <div><dt>系統／資料類型</dt><dd>{system}</dd></div>}
        {attempt.nt_account && <div><dt>送出者</dt><dd>{attempt.nt_account}</dd></div>}
        {attempt.scope && <div><dt>送出範圍</dt><dd>{SCOPE_LABELS[attempt.scope] ?? attempt.scope}</dd></div>}
        {attempt.scope_count != null && attempt.ok_count != null && <div><dt>成功／總計</dt><dd>{attempt.ok_count} / {attempt.scope_count}</dd></div>}
        {Array.isArray(attempt.formats) && <div><dt>格式</dt><dd>{attempt.formats.map((format) => FORMAT_LABELS[format] ?? format).join("、") || "無"}</dd></div>}
      </dl>}
    {attempt.service_url && <small>{attempt.service_url}</small>}
    {attempt.error && <span className="cim-muted">{attempt.error}</span>}
    {attempt.export_upload_status === "ok" && <span className="cim-muted">訓練格式包已上傳</span>}
    {attempt.export_upload_status?.startsWith("failed") && <span className="cim-muted">訓練格式包上傳失敗</span>}
  </li>;
}

export function CimSyncHistory({ manifestId, active = true, revision = 0, summary = false }: {
  manifestId: string; active?: boolean; revision?: number; summary?: boolean;
}) {
  const titleId = useId();
  const [loaded, setLoaded] = useState<{ manifestId: string; revision: number; attempts?: Attempt[]; error?: string }>();
  const current = loaded?.manifestId === manifestId && loaded.revision === revision ? loaded : undefined;
  const attempts = current?.attempts;

  useEffect(() => {
    if (!manifestId || !active) return;
    const controller = new AbortController();
    void request<{ attempts: Attempt[] }>(`/api/manifests/${encodeURIComponent(manifestId)}/cim-sync`, {
      signal: controller.signal,
    }).then(({ attempts: entries }) => {
      if (!controller.signal.aborted) setLoaded({ manifestId, revision, attempts: entries });
    }).catch((reason: unknown) => {
      if (!controller.signal.aborted) setLoaded({
        manifestId, revision, error: reason instanceof Error ? reason.message : "無法取得同步紀錄。",
      });
    });
    return () => controller.abort();
  }, [active, manifestId, revision]);

  if (!manifestId) return null;
  const Heading = summary ? "h2" : "h3";
  function rows(entries: Attempt[]) {
    return <ul className="cim-attempts">{entries.map((entry, index) =>
      <AttemptRow key={entry.attempt_id || entry.submit_id || index} attempt={entry} />)}</ul>;
  }
  return <section className={summary ? "card report-panel cim-history" : "cim-history"} aria-labelledby={titleId}>
    <Heading id={titleId}>{summary ? "同步至 Service" : "本機同步紀錄"}</Heading>
    {current?.error ? <p role="alert">無法讀取紀錄 · {current.error}</p> : !attempts ? <p className="cim-muted">正在讀取紀錄…</p>
      : attempts.length === 0 ? <p className="cim-muted">本資料集尚無同步紀錄。</p>
      : summary ? <>
        {rows(attempts.slice(0, 1))}
        {attempts.length > 1 && <details><summary>較早的同步紀錄（{attempts.length - 1} 筆）</summary>{rows(attempts.slice(1))}</details>}
      </> : rows(attempts)}
  </section>;
}
