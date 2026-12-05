import { useState, type FormEvent } from "react";
import { request } from "./api";
import { directoryDefaultPath, directoryName, directoryParams, useDirectoryPicker } from "./DirectoryPathField";
import type { DirectorySelection } from "./host";

type ImportKind = "manifests" | "assets" | "videos";
type ManifestPreview = {
  revision: string;
  profile: string;
  config_directory: string | null;
  manifests: Array<{
    manifest_id: string;
    name: string;
    item_count: number;
    importable_items: number;
    excluded_items: number;
    classification_count: number;
    review_count: number;
    export_count: number;
    already_imported: boolean;
    database_annotation_count?: number;
    working_copy?: boolean;
  }>;
};
type AssetPreview = {
  revision: string;
  sessions: Array<{ session_id: number | string; name: string; status: string; frame_count: number; issue?: string | null;
    already_imported?: boolean; anchor_frame?: number }>;
};
type PreviewRow = { id: string | number; name: string; summary: string; available: boolean };
type Result = {
  imported: Array<{ video_id?: string }>;
  already_imported: Array<{ video_id?: string }>;
  errors?: Array<{ name: string; message: string }>;
};

export function LegacyImportPanel({ onImported, onOpenVideo }: { onImported: () => void; onOpenVideo: (videoId: string) => void }) {
  const [kind, setKind] = useState<ImportKind>("manifests");
  const [database, setDatabase] = useState("");
  const [oldWorkspace, setOldWorkspace] = useState<DirectorySelection>("");
  const [sourceVideo, setSourceVideo] = useState("");
  const [mediaRoot, setMediaRoot] = useState<DirectorySelection>("");
  const mediaRootName = directoryName(mediaRoot);
  const [formerMediaRoot, setFormerMediaRoot] = useState("");
  const [formerWorkspaceRoot, setFormerWorkspaceRoot] = useState("");
  const [configRoot, setConfigRoot] = useState("");
  const [exportRoot, setExportRoot] = useState("");
  const [preview, setPreview] = useState<{ revision: string; rows: PreviewRow[]; config?: string | null } | null>(null);
  const [selected, setSelected] = useState<Array<string | number>>([]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [importedVideo, setImportedVideo] = useState("");
  const [error, setError] = useState("");
  const [issues, setIssues] = useState<Result["errors"]>();
  const picker = useDirectoryPicker();

  function resetPreview() {
    setPreview(null);
    setSelected([]);
    setMessage("");
    setImportedVideo("");
    setIssues(undefined);
    setError("");
  }

  const values = {
    former_media_root: formerMediaRoot.trim() || undefined,
    ...(kind === "videos" ? {
      ...directoryParams(oldWorkspace, "workspace_path", "workspace_folder_grant_id"),
      ...directoryParams(mediaRoot, "source_root", "media_folder_grant_id"),
      video_path: sourceVideo.trim() || undefined,
    } : kind === "manifests" ? {
      database_path: database.trim(),
      ...directoryParams(mediaRoot, "image_root", "media_folder_grant_id"),
      config_directory: configRoot.trim() || undefined, export_root: exportRoot.trim() || undefined,
    } : { database_path: database.trim(), ...directoryParams(mediaRoot, "source_root", "media_folder_grant_id"),
      former_workspace_root: formerWorkspaceRoot.trim() || undefined }),
  };
  const path = `/api/legacy/${kind}`;
  const post = (body: object) => ({ method: "POST", body: JSON.stringify(body) });

  async function chooseRoot(target: "media" | "workspace" = "media") {
    try {
      const folder = await picker.pick("dataset", directoryDefaultPath(target === "media" ? mediaRoot : oldWorkspace));
      if (folder) {
        if (target === "media") setMediaRoot(folder);
        else setOldWorkspace(folder);
        resetPreview();
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "無法開啟資料夾選擇器。");
    }
  }

  async function readPreview(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    resetPreview();
    setBusy(true);
    try {
      if (kind === "manifests") {
        const result = await request<ManifestPreview>(`${path}/preview`, post(values));
        const rows = result.manifests.map((row) => ({
          id: row.manifest_id, name: row.name, available: Boolean(row.importable_items) && !row.already_imported,
          summary: row.already_imported ? "已匯入" : [
            `${row.importable_items}／${row.item_count} 張可讀`,
            `${row.classification_count} 張有分類`,
            `${row.review_count} 張有審核紀錄`,
            `${row.export_count} 筆匯出`,
            row.working_copy && (row.database_annotation_count
              ? `會建立影像工作副本並還原 ${row.database_annotation_count} 筆標注`
              : "會建立影像工作副本"),
          ].filter(Boolean).join(" · "),
        }));
        setPreview({ revision: result.revision, rows, config: result.config_directory });
        setSelected(result.manifests.filter((row) => row.importable_items && !row.excluded_items && !row.already_imported)
          .map((row) => row.manifest_id));
      } else {
        const result = await request<AssetPreview>(`${path}/preview`, post(values));
        const rows = result.sessions.map((row) => ({
          id: row.session_id, name: row.name, available: !row.issue && !row.already_imported,
          summary: [row.already_imported && "已匯入", row.status, `${row.frame_count} 筆標注`,
            typeof row.anchor_frame === "number" && `基準第 ${row.anchor_frame + 1} 格`, row.issue].filter(Boolean).join(" · "),
        }));
        setPreview({ revision: result.revision, rows });
        setSelected(rows.filter((row) => row.available).map((row) => row.id));
        if (kind === "videos" && result.sessions[0]?.already_imported) setImportedVideo(String(result.sessions[0].session_id));
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "無法檢查舊版資料庫。");
    } finally {
      setBusy(false);
    }
  }

  async function importSelected() {
    if (!preview || !selected.length || busy) return;
    setBusy(true);
    setError("");
    setMessage("");
    setIssues(undefined);
    try {
      const result = await request<Result>(`${path}/import`, post({
        ...values, revision: preview.revision, [kind === "manifests" ? "manifest_ids" : "session_ids"]: selected,
      }));
      setMessage(`已匯入 ${result.imported.length} 筆，${result.already_imported.length} 筆先前已匯入。`);
      setIssues(result.errors);
      setImportedVideo((result.imported[0] ?? result.already_imported[0])?.video_id ?? "");
      setSelected([]);
      setPreview(null);
      onImported();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "匯入未完成。");
    } finally {
      setBusy(false);
    }
  }

  return <section className="card legacy-import" aria-labelledby="legacy-import-title">
    <h2 id="legacy-import-title">匯入 Streamlit 工作紀錄</h2>
    <form className="form-stack" onSubmit={readPreview}>
      <label>紀錄類型<select value={kind} disabled={busy} onChange={(event) => {
        setKind(event.target.value as ImportKind);
        resetPreview();
      }}>
        <option value="manifests">圖片資料集與審核紀錄</option>
        <option value="assets">統一標注平台（009）</option>
        <option value="videos">獨立影片追蹤工作區（008）</option>
      </select></label>
      {kind === "videos" ? <>
        <label>舊版影片工作區<input value={directoryName(oldWorkspace)} onChange={(event) => { setOldWorkspace(event.target.value); resetPreview(); }}
          disabled={busy} readOnly={typeof oldWorkspace !== "string"} required placeholder="選擇單一含 session.json 或 anchor_labels 的資料夾" /></label>
        {picker.available && <button className="quiet-button" type="button" disabled={busy || picker.pending}
          onClick={() => void chooseRoot("workspace")}>選擇舊版影片工作區…</button>}
      </> : <label>舊版 SQLite 檔案<input value={database} onChange={(event) => { setDatabase(event.target.value); resetPreview(); }}
        disabled={busy} required placeholder={kind === "assets" ? "例如 ~/cim_log/db/annotation.sqlite" : "輸入舊版資料集資料庫的路徑"} /></label>}
      <label>核准的媒體根資料夾<input value={mediaRootName} onChange={(event) => { setMediaRoot(event.target.value); resetPreview(); }}
        disabled={busy} readOnly={typeof mediaRoot !== "string"} required /></label>
      {picker.available && <button className="quiet-button" type="button" disabled={busy || picker.pending}
        onClick={() => void chooseRoot()}>選擇媒體根資料夾…</button>}
      {kind === "videos" && <label>指定來源影片（選填）<input value={sourceVideo} onChange={(event) => { setSourceVideo(event.target.value); resetPreview(); }}
        disabled={busy} placeholder="只有基準框或原影片改名時，填寫核准資料夾內的影片路徑" /></label>}
      <details>
        <summary>從另一台電腦或資料夾搬移時</summary>
        <label>舊版媒體根路徑（選填）<input value={formerMediaRoot} onChange={(event) => { setFormerMediaRoot(event.target.value); resetPreview(); }} disabled={busy} /></label>
        {kind === "assets" && <label>舊版工作區根路徑（選填）<input value={formerWorkspaceRoot} onChange={(event) => { setFormerWorkspaceRoot(event.target.value); resetPreview(); }}
          disabled={busy} placeholder="填寫舊路徑後，SQLite 欄位請填搬來的工作區資料夾" /></label>}
      </details>
      {kind === "manifests" && <details>
        <summary>分類與匯出紀錄位置</summary>
        <label>舊版分類設定資料夾（選填）<input value={configRoot} onChange={(event) => { setConfigRoot(event.target.value); resetPreview(); }}
          disabled={busy} placeholder="留空會尋找舊版資料庫旁的 config 資料夾" /></label>
        <label>舊版匯出根資料夾（選填）<input value={exportRoot} onChange={(event) => { setExportRoot(event.target.value); resetPreview(); }}
          disabled={busy} placeholder="填寫後可保留這個資料夾內的歷史匯出檔案連結" /></label>
      </details>}
      <button className="secondary-button" type="submit"
        disabled={busy || picker.pending || !(kind === "videos" ? directoryName(oldWorkspace).trim() : database.trim()) || !mediaRootName.trim()}>
        檢查舊版資料
      </button>
    </form>
    {error && <p className="inline-warning" role="alert">{error}</p>}
    {message && <p role="status">{message}</p>}
    {importedVideo && <button type="button" className="primary-button" disabled={busy} onClick={() => onOpenVideo(importedVideo)}>開啟已匯入影片</button>}
    {!!issues?.length && <ul>{issues.map(({ name, message }, index) => <li key={index}>{name} · {message}</li>)}</ul>}
    {preview && <div className="legacy-import-preview">
      {preview.config && <p>分類設定來源 <code>{preview.config}</code></p>}
      {preview.rows.length ? <>
        <fieldset><legend>選擇要匯入的紀錄</legend>{preview.rows.map((row) => <label className="checkbox-row" key={row.id}>
          <input type="checkbox" checked={selected.includes(row.id)} disabled={busy || !row.available} onChange={(event) => {
            const checked = event.target.checked;
            setSelected((current) => checked ? [...current, row.id] : current.filter((id) => id !== row.id));
          }} /><span><strong>{row.name}</strong><small>{row.summary}</small></span>
        </label>)}</fieldset>
        <button className="primary-button" type="button" disabled={busy || !selected.length} onClick={() => void importSelected()}>匯入已選紀錄</button>
      </> : <p>沒有可匯入的紀錄。</p>}
    </div>}
  </section>;
}
