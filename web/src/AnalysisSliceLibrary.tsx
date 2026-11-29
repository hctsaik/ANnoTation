import { useEffect, useRef, useState, type FormEvent } from "react";
import { deleteSavedAnalysisSlice, listSavedAnalysisSlices, saveAnalysisSlice, type SavedAnalysisSlice } from "./savedAnalysisSlices";
import "./analysis-slice-library.css";

type Props = {
  manifestId: string;
  count: number;
  busy: boolean;
  capture: () => Pick<SavedAnalysisSlice, "filters" | "itemIds" | "selectedId">;
  onLoad: (slice: SavedAnalysisSlice) => void;
};

const timeFormat = new Intl.DateTimeFormat("zh-TW", { dateStyle: "medium", timeStyle: "short" });

export function AnalysisSliceLibrary({ manifestId, count, busy, capture, onLoad }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const nameInput = useRef<HTMLInputElement>(null);
  const writing = useRef(false);
  const [visible, setVisible] = useState(false);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [name, setName] = useState("");
  const [slices, setSlices] = useState<SavedAnalysisSlice[]>([]);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [warning, setWarning] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  useEffect(() => {
    if (!visible) return;
    let active = true;
    setLoading(true);
    listSavedAnalysisSlices(manifestId, (message) => {
      if (active) setWarning(message);
    }).then((found) => {
      if (active) setSlices(found);
    }).catch((reason: unknown) => {
      if (active) setError(reason instanceof Error ? reason.message : "無法讀取已儲存切片。");
    }).finally(() => {
      if (active) setLoading(false);
    });
    return () => { active = false; };
  }, [manifestId, visible]);

  function open() {
    setName("");
    setError("");
    setWarning("");
    setNotice("");
    setDeleting(null);
    setVisible(true);
    dialog.current?.showModal();
    if (count > 0) nameInput.current?.focus();
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (writing.current || busy || loading || count === 0 || !name.trim()) return;
    writing.current = true;
    setSaving(true);
    setError("");
    try {
      const slice = await saveAnalysisSlice(manifestId, { ...capture(), name: name.trim() });
      setSlices((current) => [slice, ...current]);
      setName("");
      setNotice(`已儲存「${slice.name}」`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "無法儲存切片。");
    } finally {
      writing.current = false;
      setSaving(false);
    }
  }

  async function remove(slice: SavedAnalysisSlice) {
    if (writing.current || busy) return;
    writing.current = true;
    setSaving(true);
    setError("");
    try {
      await deleteSavedAnalysisSlice(manifestId, slice.id);
      setSlices((current) => current.filter((item) => item.id !== slice.id));
      setDeleting(null);
      setNotice(`已刪除「${slice.name}」`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "無法刪除切片。");
    } finally {
      writing.current = false;
      setSaving(false);
    }
  }

  return <>
    <button className="analysis-button" type="button" disabled={busy} onClick={open}>儲存與載入切片</button>
    <dialog className="analysis-slice-library" ref={dialog} aria-labelledby="analysis-slice-library-title"
      onClose={() => setVisible(false)} onCancel={(event) => { if (writing.current) event.preventDefault(); }}>
      <header>
        <h2 id="analysis-slice-library-title">分析切片</h2>
        <button className="analysis-button" type="button" disabled={saving} onClick={() => dialog.current?.close()}>關閉</button>
      </header>
      <form onSubmit={save} className="slice-library-form">
        <label>切片名稱<input ref={nameInput} value={name} placeholder="例如：週五缺陷抽查" maxLength={100} required
          disabled={count === 0 || saving} onChange={(event) => setName(event.target.value)} /></label>
        <button className="analysis-button analysis-button-primary" type="submit" disabled={!name.trim() || count === 0 || loading || saving}>儲存目前 {count.toLocaleString()} 張</button>
      </form>
      {(error || warning) && <p className="slice-library-warning" role="alert">{error || warning}</p>}
      {notice && <p className="slice-library-notice" role="status">{notice}</p>}
      <div className="slice-library-saved">
        <h3>已儲存的切片</h3>
        {loading ? <p role="status">讀取中…</p> : slices.length ? <ul>
          {slices.map((slice) => <li key={slice.id}>
            <div className="slice-library-item">
              <strong>{slice.name}</strong>
              <small>{slice.itemIds.length.toLocaleString()} 張 · {timeFormat.format(new Date(slice.createdAt))}</small>
            </div>
            {deleting === slice.id ? <div className="slice-library-actions">
              <button className="analysis-button" type="button" disabled={saving} onClick={() => setDeleting(null)}>取消</button>
              <button className="analysis-button slice-library-delete" type="button" disabled={saving} onClick={() => void remove(slice)}>確認刪除</button>
            </div> : <div className="slice-library-actions">
              <button className="analysis-button" type="button" disabled={saving || busy} aria-label={`載入切片 ${slice.name}`} onClick={() => {
                onLoad(slice);
                dialog.current?.close();
              }}>載入</button>
              <button className="analysis-button" type="button" disabled={saving} aria-label={`刪除切片 ${slice.name}`} onClick={() => setDeleting(slice.id)}>刪除</button>
            </div>}
          </li>)}
        </ul> : !error && <p>目前沒有已儲存的切片。</p>}
      </div>
    </dialog>
  </>;
}
