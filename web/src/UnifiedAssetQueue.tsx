import { Fragment, useEffect, useState, type FormEvent } from "react";
import { request } from "./api";
import { directoryDefaultPath, directoryName, directoryParams, DirectoryPathField, useDirectoryPicker } from "./DirectoryPathField";
import type { DirectorySelection } from "./host";
import "./unified-asset-queue.css";

type Status = "pending" | "in_progress" | "labeling" | "sync_pending" | "tracking" | "annotated" | "archived" | "missing";
type Asset = {
  id: string;
  name: string;
  kind: "image" | "video";
  status: Status;
  annotated_count: number;
  total_count: number;
  manifest_id?: string;
  item_id?: string | null;
  video_id?: string | null;
  correction_frames?: number[];
  clip_available?: boolean;
  legacy_status?: string;
  legacy_synced_at?: string;
  archive_path?: string;
  archive_ready?: boolean;
  summary?: { label_counts: Record<string, number>; mean_confidence: number | null; scored_shapes: number };
};
type QueueResponse = { assets: Asset[]; added?: number; archived?: number; errors?: { name: string; message: string }[] };

type Props = {
  onOpenImage: (manifestId: string, itemId: string) => void;
  onOpenVideo: (videoId: string) => void;
  onChooseFolder?: () => Promise<string | null>;
  active?: boolean;
};

const STATUS_LABELS: Record<Status, string> = {
  pending: "待標注",
  in_progress: "部分標注",
  labeling: "標注中",
  sync_pending: "同步待處理",
  tracking: "追蹤中",
  annotated: "已標注",
  archived: "已歸檔",
  missing: "來源不在原處",
};
const TYPE_LABELS = { image: "影像資料夾", video: "影片" };
const URL = "/api/asset-queue";
const videoUrl = (id: string) => `/api/videos/${encodeURIComponent(id)}`;

function awaitingLabels(asset: Asset) {
  return asset.status === "pending" || asset.status === "in_progress";
}

function canArchive(asset: Asset) {
  return asset.archive_ready ?? (asset.status === "annotated");
}

function AssetAnnotationSummary({ summary }: { summary: NonNullable<Asset["summary"]> }) {
  const labels = Object.entries(summary.label_counts);
  if (!labels.length && summary.mean_confidence === null) return null;
  return <details className="asset-queue-summary">
    <summary>標注摘要</summary>
    {!!labels.length && <ul aria-label="已儲存的物件標籤數量">{labels.map(([label, count]) => <li key={label}>{label} × {count}</li>)}</ul>}
    <small>{summary.mean_confidence === null ? "沒有已儲存的信心分數"
      : `平均信心度 ${(summary.mean_confidence * 100).toFixed(1)}% · ${summary.scored_shapes} 個有分數的物件`}</small>
  </details>;
}

function VideoCorrection({ name, videoId, frame, disabled, open }: {
  name: string; videoId: string; frame: number; disabled: boolean; open: () => void;
}) {
  const [thumbnail, setThumbnail] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    void request<{ jpeg: string }>(`${videoUrl(videoId)}/frames/${frame}/thumbnail`, { signal: controller.signal }).then(({ jpeg }) => {
      if (!controller.signal.aborted) setThumbnail(jpeg);
    }).catch(() => {
      // A frame number remains usable when its preview cannot be decoded.
    });
    return () => controller.abort();
  }, [videoId, frame]);
  return <button className="asset-queue-correction quiet-button" type="button" disabled={disabled}
    aria-label={`在 X-AnyLabeling 校正 ${name} 第 ${frame + 1} 格`} onClick={open}>
    {thumbnail && <img src={`data:image/jpeg;base64,${thumbnail}`} alt="" />}
    <span>校正第 {frame + 1} 格</span>
  </button>;
}

export function UnifiedAssetQueue({ onOpenImage, onOpenVideo, onChooseFolder, active = true }: Props) {
  const picker = useDirectoryPicker();
  const [folder, setFolder] = useState<DirectorySelection>("");
  const folderName = directoryName(folder);
  const [assets, setAssets] = useState<Asset[]>([]);
  const [query, setQuery] = useState("");
  const [kind, setKind] = useState("all");
  const [status, setStatus] = useState("all");
  const [busy, setBusy] = useState(false);
  const [choosing, setChoosing] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [scanErrors, setScanErrors] = useState<QueueResponse["errors"]>([]);
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const [archiveConfirmation, setArchiveConfirmation] = useState<{ ids: string[]; partial: number; all: boolean } | null>(null);
  const [expandedId, setExpandedId] = useState("");
  const watching = assets.some((asset) => asset.status === "tracking" || asset.status === "labeling");

  useEffect(() => {
    if (!active) return;
    let current = true;
    setBusy(true);
    request<QueueResponse>(URL).then((result) => {
      if (current) setAssets(result.assets);
    }).catch((reason: unknown) => {
      if (current) setError(reason instanceof Error ? reason.message : "無法讀取資產佇列。");
    }).finally(() => {
      if (current) setBusy(false);
    });
    return () => { current = false; };
  }, [active]);

  useEffect(() => {
    if (!active || busy || !watching) return;
    const controller = new AbortController();
    let timer: number;
    function refresh() {
      void request<QueueResponse>(URL, { signal: controller.signal }).then((result) => {
        if (!controller.signal.aborted) setAssets(result.assets);
      }).catch(() => {}).finally(() => {
        if (!controller.signal.aborted) timer = window.setTimeout(refresh, 2000);
      });
    }
    timer = window.setTimeout(refresh, 2000);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [active, busy, watching]);

  async function chooseFolder() {
    setChoosing(true);
    setError("");
    try {
      const path = onChooseFolder ? await onChooseFolder() : await picker.pick("dataset", directoryDefaultPath(folder));
      if (path) setFolder(path);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "無法開啟資料夾選擇器。");
    } finally {
      setChoosing(false);
    }
  }

  async function update(scan: boolean) {
    if (busy || (scan && !folderName.trim())) return;
    setBusy(true);
    setNotice("");
    setError("");
    if (scan) setScanErrors([]);
    try {
      const result = await request<QueueResponse>(URL, scan ? {
        method: "POST", body: JSON.stringify(directoryParams(folder, "folder_path", "folder_grant_id")),
      } : undefined);
      setAssets(result.assets);
      if (scan) {
        setScanErrors(result.errors ?? []);
        setNotice(`已掃描資料夾，新增 ${result.added ?? 0} 筆資產。`);
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "無法更新資產佇列。");
    } finally {
      setBusy(false);
    }
  }

  function scanFolder(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void update(true);
  }

  function open(asset: Asset) {
    if (asset.kind === "image" && asset.manifest_id && asset.item_id) onOpenImage(asset.manifest_id, asset.item_id);
    if (asset.kind === "video" && asset.video_id) onOpenVideo(asset.video_id);
  }

  async function openNative(asset: Asset, frame?: number) {
    if (busy) return;
    setBusy(true);
    setNotice("");
    setError("");
    try {
      const options = { method: "POST", body: JSON.stringify({ action: "open" }) };
      if (asset.kind === "image" && asset.manifest_id) {
        const path = `/api/manifests/${encodeURIComponent(asset.manifest_id)}/external-tool-session`;
        const status = await request<{ has_session: boolean; active: boolean }>(path);
        if (!status.active) {
          const result = await request<{ active: boolean }>(path, {
            ...options, body: JSON.stringify({ action: status.has_session ? "browse" : "start" }),
          });
          if (!result.active) throw new Error("X-AnyLabeling 未維持開啟。既有工作副本仍可在標注工作台同步。");
        }
      } else if (asset.kind === "video" && asset.video_id) {
        const path = videoUrl(asset.video_id);
        const initialClip = frame === undefined && !asset.clip_available;
        await request(frame === undefined ? `${path}/x-anylabeling` : `${path}/frames/${frame}/x-anylabeling`,
          initialClip ? { ...options, body: JSON.stringify({ action: "start" }) } : options);
      }
      setNotice(frame === undefined ? `已要求 X-AnyLabeling 開啟 ${asset.name}。` : `已要求 X-AnyLabeling 開啟 ${asset.name} 第 ${frame + 1} 格。`);
      setAssets((await request<QueueResponse>(URL)).assets);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "無法開啟 X-AnyLabeling。");
    } finally {
      setBusy(false);
    }
  }

  async function archive(assetIds: string[]) {
    if (busy || !assetIds.length) return;
    setBusy(true);
    setError("");
    setNotice("");
    setScanErrors([]);
    try {
      const result = await request<QueueResponse>(`${URL}/archive`, { method: "POST", body: JSON.stringify({ asset_ids: assetIds }) });
      setAssets(result.assets);
      setScanErrors(result.errors ?? []);
      setNotice(`已將 ${result.archived ?? 0} 筆資產歸檔到本機。`);
      setChecked((current) => new Set([...current].filter((id) => !assetIds.includes(id))));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "無法歸檔資產。");
    } finally {
      setBusy(false);
    }
  }

  function requestArchive(selection: Asset[], all = false) {
    const ids = selection.map((asset) => asset.id);
    const partial = selection.filter((asset) => asset.status === "in_progress").length;
    if (all || partial > 0) setArchiveConfirmation({ ids, partial, all });
    else void archive(ids);
  }

  const filtered = assets.filter((asset) => (kind === "all" || asset.kind === kind) &&
    (status === "all" || asset.status === status) && asset.name.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
  const next = filtered.find(awaitingLabels);
  const readyToArchive = assets.filter(canArchive);
  const toArchive = filtered.filter((asset) => canArchive(asset) && checked.has(asset.id));

  return <section className="card asset-queue" aria-label="資產佇列">
    <form className="asset-queue-import" onSubmit={scanFolder}>
      <DirectoryPathField value={folder} onChange={setFolder} placeholder="選擇包含圖片或影片的資料夾" required
        picker={picker.available || onChooseFolder ? { label: "選擇資產資料夾…", onClick: () => void chooseFolder(), disabled: busy, pending: choosing } : undefined} />
      <button className="primary-button" disabled={busy || choosing || !folderName.trim()} type="submit">掃描資料夾</button>
    </form>
    {error && <p className="external-tool-error" role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    {!!scanErrors?.length && <details className="asset-queue-errors" open><summary>{scanErrors.length} 筆資產處理失敗</summary>
      <ul>{scanErrors.map((issue) => <li key={`${issue.name}-${issue.message}`}>{issue.name} · {issue.message}</li>)}</ul>
    </details>}
    <div className="asset-queue-toolbar">
      <h2>資產清單 <small>{assets.length} 筆 · {assets.filter(awaitingLabels).length} 筆待處理</small></h2>
      <div className="asset-queue-actions">
        <button className="quiet-button" type="button" disabled={busy} onClick={() => void update(false)}>更新狀態</button>
        <button className="quiet-button" type="button" disabled={busy || !toArchive.length} onClick={() => requestArchive(toArchive)}>歸檔已選資產</button>
        <button className="quiet-button" type="button" disabled={busy || !readyToArchive.length}
          aria-expanded={archiveConfirmation?.all ?? false} onClick={() => requestArchive(readyToArchive, true)}>歸檔全部可備份（{readyToArchive.length}）</button>
        <button className="secondary-button" type="button" disabled={busy || !next} onClick={() => { if (next) open(next); }}>開啟下一筆待標注</button>
      </div>
    </div>
    {archiveConfirmation && <div className="asset-queue-archive-confirm" role="group" aria-label="確認歸檔資產">
      <span>將 {archiveConfirmation.ids.length} 筆資產備份到本機{archiveConfirmation.all ? "，包含篩選隱藏的資產。" : "。"}
        {archiveConfirmation.partial > 0 && <>其中 {archiveConfirmation.partial} 筆影像資料夾仍有待標注影像，備份後可繼續標注。</>}</span>
      <button className="secondary-button" disabled={busy} type="button" onClick={() => {
        void archive(archiveConfirmation.ids);
        setArchiveConfirmation(null);
      }}>{archiveConfirmation.all ? "確認全部歸檔" : "確認歸檔"}</button>
      <button className="quiet-button" type="button" onClick={() => setArchiveConfirmation(null)}>取消</button>
    </div>}
    <div className="asset-queue-filters">
      <label className="search-box"><span aria-hidden="true">⌕</span><input value={query} onChange={(event) => setQuery(event.currentTarget.value)} placeholder="搜尋資產名稱" aria-label="搜尋資產名稱" /></label>
      <select aria-label="資產類型" value={kind} onChange={(event) => setKind(event.currentTarget.value)}>
        <option value="all">所有類型</option>{Object.entries(TYPE_LABELS).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </select>
      <select aria-label="資產狀態" value={status} onChange={(event) => setStatus(event.currentTarget.value)}>
        <option value="all">所有狀態</option>{Object.entries(STATUS_LABELS).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </select>
    </div>
    <div className="asset-queue-table" aria-busy={busy}>
      {filtered.length ? <table>
        <thead><tr><th scope="col">名稱</th><th scope="col">狀態</th><th scope="col">已標注</th><th scope="col"><span className="visually-hidden">操作</span></th></tr></thead>
        <tbody>{filtered.map((asset) => {
          const nativeDisabled = busy || ["labeling", "tracking", "missing"].includes(asset.status);
          const expanded = asset.id === expandedId;
          const videoId = asset.video_id;
          return <Fragment key={asset.id}><tr>
          <td><div className="asset-queue-name">
            {canArchive(asset) && <input type="checkbox" aria-label={`選取 ${asset.name} 以歸檔`} checked={checked.has(asset.id)} disabled={busy}
              onChange={(event) => {
                const selected = event.currentTarget.checked;
                setChecked((current) => {
                  const updated = new Set(current);
                  if (selected) updated.add(asset.id);
                  else updated.delete(asset.id);
                  return updated;
                });
              }} />}
            <div><strong>{asset.name}</strong><small>{TYPE_LABELS[asset.kind]}</small></div>
          </div>{asset.archive_path && <details className="asset-queue-archive"><summary>本機歸檔位置</summary><code>{asset.archive_path}</code></details>}</td>
          <td><span className={`asset-queue-status ${asset.status}`}>{STATUS_LABELS[asset.status]}</span>
            {asset.legacy_status && <small>舊版狀態 {asset.legacy_status}</small>}
            {asset.legacy_synced_at && <small>舊版同步 {asset.legacy_synced_at}</small>}
          </td>
          <td><span className="asset-queue-count">{asset.annotated_count} / {asset.total_count}</span>
            {asset.summary && <AssetAnnotationSummary summary={asset.summary} />}</td>
          <td><div className="asset-queue-row-actions">
            <button className="quiet-button" type="button" disabled={busy || asset.status === "missing"}
              aria-label={`開啟 ${asset.name}`} onClick={() => open(asset)}>開啟</button>
            {asset.kind === "image" && asset.manifest_id && <button className="quiet-button" type="button" disabled={nativeDisabled}
              aria-label={`在 X-AnyLabeling 開啟 ${asset.name} 的資料夾`} onClick={() => void openNative(asset)}>X-AnyLabeling</button>}
            {asset.kind === "video" && asset.video_id && (asset.clip_available || asset.status === "pending") &&
              <button className="quiet-button" type="button" disabled={nativeDisabled}
                aria-label={`在 X-AnyLabeling 開啟 ${asset.name} 的${asset.clip_available ? "整段結果" : "起始片段"}`}
                onClick={() => void openNative(asset)}>X-AnyLabeling {asset.clip_available ? "整段" : "開始標注"}</button>}
            {asset.video_id && Boolean(asset.correction_frames?.length) && <button className="quiet-button" type="button"
              aria-expanded={expanded} aria-controls={`asset-video-frames-${asset.id}`} aria-label={`${asset.name} 校正影格`}
              onClick={() => setExpandedId(expanded ? "" : asset.id)}>校正影格</button>}
          </div></td>
        </tr>
        {expanded && videoId && Boolean(asset.correction_frames?.length) && <tr id={`asset-video-frames-${asset.id}`}><td colSpan={4} className="asset-queue-corrections-cell">
          <div className="asset-queue-correction-grid" role="group" aria-label={`${asset.name} 的校正縮圖`}>
            {asset.correction_frames?.map((frame) => <VideoCorrection key={frame} name={asset.name} videoId={videoId} frame={frame}
              disabled={nativeDisabled} open={() => void openNative(asset, frame)} />)}
          </div>
        </td></tr>}</Fragment>;
        })}</tbody>
      </table> : <p className="asset-queue-empty muted">{busy ? "正在更新資產佇列…" : assets.length ? "沒有符合篩選條件的資產。" : "選擇資料夾後掃描資產。"}</p>}
    </div>
  </section>;
}
