import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { request } from "./api";
import { differences } from "./SaveConflictDialog";
import type { Annotation } from "./types";
import "./annotation-recovery.css";

type Entry = { id: string; draft: boolean; created: string; count: number; changed: boolean };
type Props = {
  manifestId: string;
  itemId: string;
  detail: { annotation: Annotation; revision: string };
  dirty: boolean;
  blocked: boolean;
  onRestore: (annotation: Annotation) => void;
};

function message(reason: unknown) {
  return reason instanceof Error ? reason.message : "請稍後再試。";
}

function editable(annotation: Annotation): Annotation {
  return { shapes: annotation.shapes, flags: annotation.flags ?? {} };
}

function ifMatch(revision: string) {
  return { "If-Match": '"' + revision + '"' };
}

function timestamp(value: string) {
  return new Date(value).toLocaleString("zh-TW", {
    month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
  });
}

export function AnnotationRecovery({ manifestId, itemId, detail, dirty, blocked, onRestore }: Props) {
  const path = `/api/manifests/${encodeURIComponent(manifestId)}/items/${encodeURIComponent(itemId)}/recovery`;
  const { revision, annotation } = detail;
  const [writer] = useState(() => crypto.randomUUID().replaceAll("-", ""));
  const [entries, setEntries] = useState<Entry[]>([]);
  const [visible, setVisible] = useState(false);
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const [draftState, setDraftState] = useState<"writing" | "saved" | null>(null);
  const queue = useRef(Promise.resolve());

  useEffect(() => {
    if (!revision || dirty) return;
    const controller = new AbortController();
    setDraftState(null);
    setError("");
    request<{records: Entry[]}>(path, { headers: ifMatch(revision), signal: controller.signal })
      .then(({ records }) => {
        if (!controller.signal.aborted) setEntries(records);
      }).catch(reason => {
        if (!controller.signal.aborted) setError("無法載入歷史版本。" + message(reason));
      });
    return () => controller.abort();
  }, [path, revision, dirty, retry]);

  useEffect(() => {
    if (!dirty || !revision) return;
    // Write each committed edit immediately, independently of the user's
    // autosave choice. Coalesce edits queued behind a slow local request.
    let active = true;
    setDraftState("writing");
    queue.current = queue.current.then(async () => {
      if (!active) return;
      try {
        const body = JSON.stringify(editable(annotation));
        await request(path + "/draft/" + writer, {
          method: "POST", headers: ifMatch(revision), body,
          keepalive: new TextEncoder().encode(body).length < 60000,
        });
        if (active) { setError(""); setDraftState("saved"); }
      } catch (reason) {
        if (active) {
          setDraftState(null);
          setError("草稿尚未備份。" + message(reason));
        }
      }
    });
    return () => { active = false; };
  }, [dirty, annotation, revision, path, writer, retry]);

  const hasDraft = entries.some(row => row.draft && row.id !== writer);
  const hint = error || (hasDraft ? "有可恢復草稿" : draftState === "saved" ? "草稿已備份" :
    draftState === "writing" ? "正在備份草稿…" : "檢視差異並還原先前的標註");
  return <>
    <button type="button" className="quiet-button recovery-trigger" aria-label="歷史版本"
      data-warning={Boolean(error || hasDraft)} data-draft={draftState ?? undefined}
      aria-description={hint} title={hint} aria-haspopup="dialog"
      onClick={() => setVisible(true)}>
      <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none"
        stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
        <path d="M3 4v6h6M3.5 10a9 9 0 1 1 1.6 7M12 7v5l3.5 2" />
      </svg>
      <span>{error ? "備份異常" : hasDraft ? "有可恢復草稿" : "歷史版本"}</span>
    </button>
    {visible && <RecoveryDialog key={revision} entries={entries} path={path} revision={revision}
      current={annotation} dirty={dirty} blocked={blocked} error={error}
      retry={() => setRetry(value => value + 1)}
      onClose={() => setVisible(false)}
      onRestore={value => {
        setVisible(false);
        onRestore({ ...annotation, ...editable(value) });
      }} onDiscard={id => setEntries(rows => rows.filter(row => row.id !== id))} />}
  </>;
}

type DialogProps = {
  entries: Entry[]; path: string; revision: string; current: Annotation;
  dirty: boolean; blocked: boolean; error: string; retry: () => void;
  onClose: () => void; onRestore: Props["onRestore"]; onDiscard: (id: string) => void;
};

function RecoveryDialog({ entries, path, revision, current, dirty, blocked, error, retry, onClose, onRestore, onDiscard }: DialogProps) {
  const modal = useRef<HTMLDialogElement>(null);
  const [record, setRecord] = useState<string>();
  const entry = entries.find(row => row.id === record) ?? entries[0];
  const [loaded, setLoaded] = useState<{id: string; annotation: Annotation}>();
  const [warning, setWarning] = useState("");
  const [discard, setDiscard] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [pending, setPending] = useState(false);
  const [limit, setLimit] = useState(24);
  const preview = entry && loaded?.id === entry.id ? loaded.annotation : undefined;
  const rows = useMemo(() => preview ? differences(editable(current), preview) : [], [current, preview]);

  useLayoutEffect(() => {
    const dialog = modal.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);

  useEffect(() => {
    setLoaded(undefined);
    setWarning("");
    setDiscard(false);
    setConfirmed(false);
    setLimit(24);
    if (!entry) return;
    const controller = new AbortController();
    request<{annotation: Annotation}>(path + "/" + entry.id, { headers: ifMatch(revision), signal: controller.signal })
      .then(({annotation}) => {
        if (!controller.signal.aborted) setLoaded({ id: entry.id, annotation });
      }).catch(reason => {
        if (!controller.signal.aborted) setWarning(message(reason));
      });
    return () => controller.abort();
  }, [entry, revision, path]);

  async function discardDraft() {
    if (!entry?.draft || dirty || blocked || pending) return;
    setPending(true);
    try {
      await request(path + "/discard/" + entry.id, {
        headers: ifMatch(revision), method: "POST", body: JSON.stringify({ created: entry.created }),
      });
      onDiscard(entry.id);
    } catch (reason) { setWarning(message(reason)); }
    finally { setPending(false); }
  }

  const changedDraft = entry?.draft && entry.changed;
  return <dialog ref={modal} className="recovery-dialog" aria-labelledby="recovery-heading"
    onCancel={event => { event.preventDefault(); if (!pending) onClose(); }}
    onKeyDown={event => { event.stopPropagation(); if (event.key === "Enter" && event.repeat) event.preventDefault(); }}>
    <header>
      <div><h2 id="recovery-heading">歷史版本</h2>
        <p>保留此圖最近 20 份變更前的標註。還原後會沿用你的自動保存設定。</p></div>
      <button className="quiet-button" type="button" onClick={onClose} disabled={pending} aria-label="關閉歷史版本">×</button>
    </header>
    {error && <p role="alert">{error} <button type="button" className="text-action" onClick={retry}>重試</button></p>}
    {dirty && <p role="status">請先保存目前的標註，再還原其他版本。</p>}
    {blocked && !dirty && <p role="status">目前只能檢視版本。請先結束編修或確認影像可供編輯。</p>}
    {entry ? <div className="recovery-content">
      <nav aria-label="版本清單">
        {entries.map(row => <button key={row.id} type="button" aria-pressed={row.id === entry.id} disabled={pending}
          onClick={() => setRecord(row.id)}>
          <strong>{row.draft ? "未保存草稿" : "保存前"} · {row.count} 個圖形</strong>
          <time dateTime={row.created}>{timestamp(row.created)}</time>
        </button>)}
      </nav>
      <section>
        {warning ? <p role="alert">{warning}</p> : !preview ? <p role="status">讀取版本中…</p>
          : !rows.length ? <p>與目前的圖形及旗標相同。</p>
          : <><p>依物件順序比較，共 {rows.length} 處差異。</p>
            <table><thead><tr><th>欄位</th><th>目前畫布</th><th>選取版本</th></tr></thead>
              <tbody>{rows.slice(0, limit).map(row => <tr key={row.name}>
                <th scope="row">{row.name}</th><td>{row.local}</td><td>{row.disk}</td>
              </tr>)}</tbody>
            </table>
            {limit < rows.length && <button className="text-action" type="button" onClick={() => setLimit(v => v + 24)}>更多差異</button>}
          </>}
      </section>
    </div> : !error && <p>這張影像還沒有其他版本。</p>}
    {changedDraft && <label className="recovery-confirm">
      <input type="checkbox" checked={confirmed} onChange={event => setConfirmed(event.target.checked)} />
      草稿建立後原標註已變更。我已比對，仍要套用這份草稿。
    </label>}
    <footer>
      {entry?.draft && !dirty && (discard
        ? <><span>放棄後無法復原這份草稿。</span>
          <button type="button" className="secondary-button" disabled={blocked || pending} onClick={() => void discardDraft()}>確認放棄草稿</button></>
        : <button type="button" className="text-action" disabled={blocked || pending} onClick={() => setDiscard(true)}>放棄草稿</button>)}
      <button type="button" className="secondary-button" onClick={onClose} disabled={pending}>取消</button>
      {entry && <button className="primary-button" type="button" onClick={() => preview && onRestore(preview)}
        disabled={!preview || !rows.length || Boolean(warning) || dirty || blocked || pending || (changedDraft && !confirmed)}>
        {entry.draft ? "恢復草稿" : "還原此版本"}</button>}
    </footer>
  </dialog>;
}
