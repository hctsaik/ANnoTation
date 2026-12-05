import { useEffect, useRef, useState, type FormEvent } from "react";
import { request } from "./api";
import { CIM_STATUS_LABELS, CimStatus, CimSyncHistory, displayCimTime } from "./CimSyncHistory";
import "./cim-service.css";

const SYSTEMS = ["iWISC", "SMM"];
const DATA_TYPES = ["Simulation", "Issue", "Retrain"];

type ImportedManifest = { manifest_id: string; name: string; item_count: number; source_type?: string };
type Props = {
  manifestId: string;
  manifestName?: string;
  disabled?: boolean;
  onManifestCreated?: (manifest: ImportedManifest) => void;
};
type ValidationIssue = { severity: "error" | "warning" | "info"; code: string; item_id: string; message: string };
type SyncPreview = {
  can_submit: boolean;
  preview_id: string | null;
  error: string | null;
  scope_count: number;
  total_count: number;
  validation_issues: ValidationIssue[];
};
type SyncResult = {
  mode: string;
  error?: string | null;
  history_error?: string;
  ok_count?: number;
  failed_count?: number;
  export_upload_status?: string;
  validation_issues?: Array<{ message: string }>;
  chunk_results?: Array<{ chunk: number; error?: string }>;
};
type ArchiveFilters = {
  service_url: string;
  nt_account: string;
  system_name: string;
  data_type: string;
  date_from: string;
  date_to: string;
};
type Submission = {
  submit_id: string;
  dataset_id?: string;
  timestamp?: string;
  system_name?: string;
  data_type?: string;
  nt_account?: string;
  status?: string;
  item_count?: number;
  description?: string;
};
type ArchivePage = { total: number; page: number; page_size: number; items: Submission[] };
type Download = { submit_id: string; zip_path: string; extract_dir: string; size_bytes: number; manifest: ImportedManifest | null; ingest_error?: string };

function localDate(daysFromToday = 0) {
  const date = new Date();
  date.setDate(date.getDate() + daysFromToday);
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

function errorMessage(reason: unknown) {
  return reason instanceof Error ? reason.message : "CIM Service 操作未完成。";
}

export function CimServicePanel({ manifestId, manifestName, disabled = false, onManifestCreated }: Props) {
  const [view, setView] = useState<"sync" | "archive">("sync");
  const [savedServiceUrl, setSavedServiceUrl] = useState("");
  const [serviceUrlDraft, setServiceUrlDraft] = useState<string | null>(null);
  const [account, setAccount] = useState("");
  const [system, setSystem] = useState(SYSTEMS[0]);
  const [dataType, setDataType] = useState(DATA_TYPES[0]);
  const [destination, setDestination] = useState<string | null>(null);
  const [scope, setScope] = useState("full");
  const [format, setFormat] = useState("coco_json");
  const [description, setDescription] = useState("");
  const [archiveSystem, setArchiveSystem] = useState("");
  const [archiveType, setArchiveType] = useState("");
  const [dateFrom, setDateFrom] = useState(() => localDate(-30));
  const [dateTo, setDateTo] = useState(() => localDate());
  const [pending, setPending] = useState<"preview" | "sync" | "query" | "download" | null>(null);
  const operation = useRef(false);
  const [error, setError] = useState("");
  const [historyRevision, setHistoryRevision] = useState(0);
  const [preview, setPreview] = useState<{ formKey: string; response: SyncPreview }>();
  const [result, setResult] = useState<{ manifestId: string; response: SyncResult }>();
  const [archive, setArchive] = useState<{ filters: ArchiveFilters; result: ArchivePage }>();
  const [download, setDownload] = useState<Download>();

  const inactive = disabled || pending !== null;
  const serviceUrl = serviceUrlDraft ?? savedServiceUrl;
  const syncPath = `/api/manifests/${encodeURIComponent(manifestId)}/cim-sync`;
  const target = destination ?? `${system}_${dataType}_${localDate().replaceAll("-", "")}`;
  const syncOptions = {
    service_url: serviceUrl, dataset_id: target, nt_account: account, system_name: system,
    data_type: dataType, scope, export_format: format, description,
  };
  const formKey = JSON.stringify([manifestId, syncOptions]);
  const previewResult = preview?.formKey === formKey ? preview.response : undefined;
  const canPrepare = Boolean(manifestId && serviceUrl.trim() && target.trim() && account.trim());
  const syncResult = result?.manifestId === manifestId ? result.response : undefined;
  const page = archive?.result.page ?? 1;
  const pages = archive ? Math.max(1, Math.ceil(archive.result.total / archive.result.page_size)) : 1;

  useEffect(() => {
    const controller = new AbortController();
    void request<{ service_url: string }>("/api/cim/settings", { signal: controller.signal }).then(({ service_url }) => {
      if (!controller.signal.aborted && typeof service_url === "string") setSavedServiceUrl(service_url);
    }).catch(() => {});
    return () => controller.abort();
  }, []);

  async function perform(kind: NonNullable<typeof pending>, action: () => Promise<void>) {
    if (inactive || operation.current) return;
    operation.current = true;
    setError("");
    setPending(kind);
    try {
      await action();
    } catch (reason: unknown) {
      setError(errorMessage(reason));
    } finally {
      operation.current = false;
      setPending(null);
    }
  }

  function prepare(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canPrepare) return;
    void perform("preview", async () => {
      setResult(undefined);
      setPreview(undefined);
      const response = await request<SyncPreview>(`${syncPath}/preview`, { method: "POST", body: JSON.stringify(syncOptions) });
      setPreview({ formKey, response });
    });
  }

  function submit() {
    if (!canPrepare || !previewResult?.can_submit || !previewResult.preview_id) return;
    const previewId = previewResult.preview_id;
    void perform("sync", async () => {
      setResult(undefined);
      setPreview(undefined);
      const response = await request<SyncResult>(syncPath, { method: "POST", body: JSON.stringify({ ...syncOptions, preview_id: previewId }) });
      setResult({ manifestId, response });
      setHistoryRevision((previous) => previous + 1);
    });
  }

  function query(filters: ArchiveFilters, nextPage: number) {
    void perform("query", async () => {
      setDownload(undefined);
      if (nextPage === 1) setArchive(undefined);
      const response = await request<ArchivePage>("/api/cim/submissions/query", { method: "POST", body: JSON.stringify({ ...filters, page: nextPage }) });
      setArchive({ filters, result: response });
    });
  }

  function queryArchive(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!serviceUrl.trim() || (dateFrom && dateTo && dateFrom > dateTo)) return;
    query({ service_url: serviceUrl, nt_account: account, system_name: archiveSystem, data_type: archiveType, date_from: dateFrom, date_to: dateTo }, 1);
  }

  function retrieve(submitId: string) {
    if (!archive) return;
    void perform("download", async () => {
      setDownload(undefined);
      const { service_url, nt_account } = archive.filters;
      const response = await request<Download>("/api/cim/submissions/download", {
        method: "POST", body: JSON.stringify({ service_url, nt_account, submit_id: submitId }),
      });
      setDownload(response);
    });
  }

  return <section className="cim-service card" aria-labelledby="cim-service-title">
    <div className="cim-heading"><h2 id="cim-service-title">CIM Service</h2>
      <div className="analysis-actions" role="group" aria-label="CIM Service 操作">
        <button className="quiet-button" aria-pressed={view === "sync"} type="button" disabled={inactive}
          onClick={() => { setError(""); setView("sync"); }}>同步標注</button>
        <button className="quiet-button" aria-pressed={view === "archive"} type="button" disabled={inactive}
          onClick={() => { setError(""); setView("archive"); }}>上傳批次紀錄</button>
      </div>
    </div>
    {error && <p className="cim-notice error" role="alert">{error}</p>}
    <div className="cim-fields">
      <label>Service URL<input type="url" placeholder="https://service.example.com" value={serviceUrl} disabled={inactive} onChange={(event) => setServiceUrlDraft(event.target.value)} /></label>
      <label>{view === "sync" ? "NT Account" : "NT Account（選填）"}<input value={account} maxLength={128} disabled={inactive} onChange={(event) => setAccount(event.target.value)} /></label>
    </div>
    {view === "sync" ? <>
      {manifestId ? <form className="cim-form" onSubmit={prepare}>
        <p className="cim-muted">目前資料集 · {manifestName || manifestId}</p>
        <fieldset className="cim-fields" disabled={inactive}>
          <label>系統名稱<select value={system} onChange={(event) => setSystem(event.target.value)}>{SYSTEMS.map((option) => <option key={option}>{option}</option>)}</select></label>
          <label>資料類型<select value={dataType} onChange={(event) => setDataType(event.target.value)}>{DATA_TYPES.map((option) => <option key={option}>{option}</option>)}</select></label>
          <label>送出範圍<select value={scope} onChange={(event) => setScope(event.target.value)}><option value="full">全部影像</option><option value="partial">有標注或分類的影像</option></select></label>
          <label>訓練格式<select value={format} onChange={(event) => setFormat(event.target.value)}><option value="coco_json">COCO JSON</option><option value="yolo_txt">YOLO TXT</option><option value="none">不上傳格式包</option></select></label>
          <label className="cim-wide">遠端資料集 ID<input value={target} maxLength={128} required onChange={(event) => setDestination(event.target.value)} /></label>
          <label className="cim-wide">資料描述（選填）<textarea value={description} maxLength={2000} rows={2} onChange={(event) => setDescription(event.target.value)} /></label>
        </fieldset>
        {previewResult && <div className={`cim-notice cim-preflight${previewResult.can_submit ? "" : " error"}`} role={previewResult.can_submit ? "status" : "alert"}>
          <strong>驗證摘要</strong>
          <span>{previewResult.scope_count.toLocaleString()} / {previewResult.total_count.toLocaleString()} 張影像符合送出範圍</span>
          {previewResult.error && <span>{previewResult.error}</span>}
          {previewResult.validation_issues.length > 0 && <ul>{previewResult.validation_issues.map(({ severity, code, item_id, message }, index) =>
            <li data-severity={severity} key={`${code}-${item_id}-${index}`}>{severity === "warning" && <strong>注意 · </strong>}{message}</li>
          )}</ul>}
        </div>}
        <div className="cim-sync-actions">
          <button className={previewResult?.can_submit ? "quiet-button" : "primary-button"} type="submit"
            disabled={inactive || !canPrepare}>{pending === "preview" ? "驗證中…" : previewResult ? "重新驗證" : "預覽並驗證送出範圍"}</button>
          <button className={previewResult?.can_submit ? "primary-button" : "quiet-button"} type="button" onClick={submit}
            disabled={inactive || !canPrepare || !previewResult?.can_submit || !previewResult.preview_id}>{pending === "sync" ? "正在送出…" : "送出標注至 Service"}</button>
        </div>
      </form> : <p className="cim-muted">選擇資料集後即可送出標注。</p>}

      {syncResult && <div className={`cim-notice${syncResult.mode === "done" ? "" : " error"}`} role={syncResult.mode === "done" ? "status" : "alert"}>
        <strong>{CIM_STATUS_LABELS[syncResult.mode] ?? "同步結果"}</strong>
        {(syncResult.ok_count !== undefined || syncResult.failed_count !== undefined) && <span>{syncResult.ok_count ?? 0} 張成功 · {syncResult.failed_count ?? 0} 張失敗</span>}
        {syncResult.error && <span>{syncResult.error}</span>}
        {syncResult.history_error && <span>{syncResult.history_error}</span>}
        {syncResult.export_upload_status === "ok" && <span>訓練格式包已上傳</span>}
        {syncResult.export_upload_status?.startsWith("failed") && <span>訓練格式包上傳失敗 · {syncResult.export_upload_status.slice(7).trim()}</span>}
        {Boolean(syncResult.validation_issues?.length) && <ul>{syncResult.validation_issues?.map(({ message }, index) => <li key={index}>{message}</li>)}</ul>}
        {Boolean(syncResult.chunk_results?.some(({ error }) => error)) && <ul>{syncResult.chunk_results?.filter(({ error }) => error).map(({ chunk, error }) => <li key={chunk}>第 {chunk + 1} 批 · {error}</li>)}</ul>}
      </div>}

      <CimSyncHistory manifestId={manifestId} revision={historyRevision} />
    </> : <>
      <form className="cim-form" onSubmit={queryArchive}>
        <fieldset className="cim-fields" disabled={inactive}>
          <label>系統名稱<select value={archiveSystem} onChange={(event) => setArchiveSystem(event.target.value)}><option value="">全部系統</option>{SYSTEMS.map((option) => <option key={option}>{option}</option>)}</select></label>
          <label>資料類型<select value={archiveType} onChange={(event) => setArchiveType(event.target.value)}><option value="">全部類型</option>{DATA_TYPES.map((option) => <option key={option}>{option}</option>)}</select></label>
          <label>起始日期<input type="date" value={dateFrom} max={dateTo || undefined} onChange={(event) => setDateFrom(event.target.value)} /></label>
          <label>結束日期<input type="date" value={dateTo} min={dateFrom || undefined} onChange={(event) => setDateTo(event.target.value)} /></label>
        </fieldset>
        <button className="primary-button" type="submit" disabled={inactive || !serviceUrl.trim() || Boolean(dateFrom && dateTo && dateFrom > dateTo)}>{pending === "query" ? "查詢中…" : "查詢上傳批次"}</button>
      </form>
      {archive && <section className="cim-history" aria-labelledby="cim-archive-title">
        <h3 id="cim-archive-title">上傳批次 · {archive.result.total.toLocaleString()} 筆</h3>
        {archive.result.items.length ? <ul className="cim-attempts">
          {archive.result.items.map((submission, index) => <li className="cim-submission" key={submission.submit_id || index}>
            <div><div className="cim-row-title"><strong title={submission.submit_id}>{submission.dataset_id || submission.submit_id || "—"}</strong><CimStatus value={submission.status} /></div>
              <small>{[displayCimTime(submission.timestamp), submission.system_name, submission.data_type, submission.nt_account, `${submission.item_count ?? 0} 張`].filter(Boolean).join(" · ")}</small>
              {submission.description && <p>{submission.description}</p>}</div>
            <button className="quiet-button" type="button" disabled={inactive || !submission.submit_id || ["failed", "fail", "error"].includes(submission.status ?? "")}
              aria-label={`重新下載 ${submission.submit_id}`} onClick={() => retrieve(submission.submit_id)}>{pending === "download" ? "正在下載…" : "重新下載"}</button>
          </li>)}
        </ul> : <p className="cim-muted">沒有符合條件的上傳批次。</p>}
        {pages > 1 && <div className="cim-paging" role="group" aria-label="上傳批次分頁">
          <button className="quiet-button" type="button" disabled={inactive || page <= 1} onClick={() => query(archive.filters, page - 1)}>上一頁</button>
          <span>第 {page} / {pages} 頁</span>
          <button className="quiet-button" type="button" disabled={inactive || page >= pages} onClick={() => query(archive.filters, page + 1)}>下一頁</button>
        </div>}
      </section>}
      {download && <div className="cim-notice" role="status">
        <strong>已儲存下載批次 · {download.submit_id}</strong>
        <code>{download.extract_dir}</code>
        {download.manifest ? <>
          <span>已匯入 {download.manifest.item_count} 張影像</span>
          {onManifestCreated && <button className="quiet-button" type="button" disabled={inactive} onClick={() => { if (download.manifest) onManifestCreated(download.manifest); }}>開啟下載的資料集</button>}
        </> : <span>{download.ingest_error ?? "此批次未包含可匯入的影像。"}</span>}
      </div>}
    </>}
  </section>;
}
