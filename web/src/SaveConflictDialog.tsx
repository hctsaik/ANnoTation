import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api } from "./api";
import type { Annotation } from "./types";

type Detail = Awaited<ReturnType<typeof api.detail>>;
type Props = {
  manifestId: string;
  draft: Detail;
  onKeep: () => void;
  onReload: (revision: string) => Promise<void>;
};

const fieldNames = new Map(Object.entries({
  label: "類別", points: "座標", shape_type: "形狀", score: "信心度", group_id: "群組",
  flags: "旗標", attributes: "屬性", description: "說明", difficult: "難例",
  imageWidth: "影像寬度", imageHeight: "影像高度", version: "版本",
}));

export function differences(local: Annotation, disk: Annotation) {
  const rows: { name: string; local: string; disk: string }[] = [];
  function compare(prefix: string, left: Record<string, unknown>, right: Record<string, unknown>) {
    for (const key of new Set(["label", "points", "shape_type", "score", ...Object.keys(left), ...Object.keys(right)])) {
      if (key === "mask" && (typeof left[key] === "string" || typeof right[key] === "string")) {
        if (left[key] === right[key]) continue;
        const summary = (value: unknown) => typeof value === "string" ? `PNG · Base64 ${value.length} 字元` : "—";
        rows.push({ name: prefix + "遮罩圖檔（內容不同）", local: summary(left[key]), disk: summary(right[key]) });
        continue;
      }
      const a = JSON.stringify(left[key]);
      const b = JSON.stringify(right[key]);
      if (a === b) continue;
      const field = fieldNames.get(key) ?? key;
      rows.push({ name: prefix + field, local: a ?? "—", disk: b ?? "—" });
    }
  }
  const { shapes: a, ...left } = local;
  const { shapes: b, ...right } = disk;
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    compare(`#${i + 1} · `, a[i] ?? {}, b[i] ?? {});
  }
  compare("文件 · ", left, right);
  return rows;
}

export function SaveConflictDialog({ manifestId, draft, onKeep, onReload }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [external, setExternal] = useState<Detail | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState("");
  const [confirming, setConfirming] = useState(false);
  const [loading, setLoading] = useState(false);
  const [limit, setLimit] = useState(30);
  const rows = useMemo(() => external ? differences(draft.annotation, external.annotation) : [], [draft, external]);
  useEffect(() => setConfirming(false), [draft.annotation]);

  useLayoutEffect(() => {
    const modal = dialog.current!;
    modal.showModal();
    return () => modal.close();
  }, []);

  useEffect(() => {
    let active = true;
    api.detail(manifestId, draft.item.item_id).then((value) => {
      if (active) setExternal(value);
    }).catch((reason: unknown) => {
      if (active) setError(reason instanceof Error ? reason.message : "無法讀取外部檔案");
    });
    return () => { active = false; };
  }, [manifestId, draft.item.item_id, attempt]);

  async function reload() {
    if (!external || loading) return;
    setLoading(true);
    setError("");
    try {
      await onReload(external.revision);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "重新載入失敗");
      setConfirming(false);
      setLoading(false);
    }
  }

  return <dialog className="save-comparison" ref={dialog} aria-labelledby="compare-title"
    onKeyDown={(event) => {
      // Reload and its destructive confirmation share focus. Require a fresh Enter press.
      if (event.key === "Enter" && event.repeat) event.preventDefault();
    }}
    onCancel={(event) => { event.preventDefault(); if (!loading) onKeep(); }}>
    <h2 id="compare-title">檢視差異 · {draft.item.name}</h2>
    {external ? <>
      <p>{external.image_revision !== draft.image_revision ? "原圖已變更。" : "原圖未變更。"}依檔案順序比對圖形，編號代表所在位置。</p>
      {external.annotation_read_only_reason && <p role="alert">{external.annotation_read_only_reason}</p>}
      <div className="comparison-rows" tabIndex={0} role="region" aria-label="標注差異">
        <table>
          <thead><tr><th>欄位</th><th>目前草稿 · {draft.annotation.shapes.length} 個圖形</th>
            <th>外部檔案 · {external.annotation.shapes.length} 個圖形</th></tr></thead>
          <tbody>{rows.slice(0, limit).map(({ name, local, disk }) => <tr key={name}>
            <th scope="row">{name}</th><td>{local}</td><td>{disk}</td>
          </tr>)}</tbody>
        </table>
        {!rows.length && <p>標注欄位相同。</p>}
        {rows.length > limit && <button className="text-action" type="button" onClick={() => setLimit(limit + 30)}>顯示更多差異（還有 {rows.length - limit} 項）</button>}
      </div>
    </> : !error && <p role="status">正在讀取外部檔案…</p>}
    {error && <p role="alert">草稿仍保留。{error}</p>}
    {confirming && <p role="alert">重新載入會放棄這張圖的未儲存修改，並清除復原紀錄。</p>}
    <footer>
      <button className="secondary-button" type="button" onClick={onKeep} disabled={loading}>保留草稿</button>
      {(error || external?.annotation_read_only_reason) && <button type="button" className="secondary-button" onClick={() => {
        setExternal(null);
        setConfirming(false);
        setError("");
        setAttempt(attempt + 1);
      }}>重新比對</button>}
      {external && !external.annotation_read_only_reason && (confirming
        ? <button type="button" className="primary-button discard-draft" disabled={loading} onClick={() => void reload()}>確認放棄草稿並重新載入</button>
        : <button type="button" className="primary-button" onClick={() => setConfirming(true)}>重新載入</button>)}
    </footer>
  </dialog>;
}
