import { useEffect, useMemo, useRef, useState, type Ref } from "react";
import { matchCvReview, parseCvReport, type CvReport } from "./cvReview";
import type { Item, Shape } from "./types";

type Props = {
  pickerRef: Ref<HTMLInputElement>;
  item: Item | null;
  items: Item[];
  shapes: Shape[];
  imageUrl: string;
  onReveal: () => void;
  onQueue?: (note:string) => void;
};

// A report is local to this workspace. Only show a verdict after checking the
// exact image bytes, label and geometry against the current (possibly dirty) draft.
export function CvReviewImport({ pickerRef, item, items, shapes, imageUrl, onReveal, onQueue }: Props) {
  const [report, setReport] = useState<CvReport | null>(null);
  const [loadError, setLoadError] = useState("");
  const [digest, setDigest] = useState<{ url: string; sha: string } | null>(null);
  const sequence = useRef(0);
  const resultPanel = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!report || !imageUrl) return;
    const abort = new AbortController();
    async function readSource() {
      const response = await fetch(imageUrl, { signal: abort.signal });
      if (!response.ok) throw Error("無法讀取原圖");
      const hash = await crypto.subtle.digest("SHA-256", await response.arrayBuffer());
      const sha = Array.from(new Uint8Array(hash), n => n.toString(16).padStart(2, "0")).join("");
      if (!abort.signal.aborted) setDigest({ url: imageUrl, sha });
    }
    readSource().catch(() => { if (!abort.signal.aborted) setDigest({ url: imageUrl, sha: "" }); });
    return () => abort.abort();
  }, [imageUrl, report]);

  async function read(file: File) {
    const request = ++sequence.current;
    onReveal();
    setLoadError("");
    setReport(null);
    try {
      if (file.size > 4 * 1024 * 1024) throw Error("報告超過 4 MiB，請分批匯出。");
      const result = parseCvReport(JSON.parse(await file.text()), file.name);
      if (request === sequence.current) setReport(result);
    } catch (error) {
      if (request === sequence.current) setLoadError(error instanceof SyntaxError ? "請選擇有效的 JSON 檔。"
        : error instanceof Error ? error.message : "無法讀取報告。");
    }
  }
  useEffect(() => {
    if (report || loadError) resultPanel.current?.scrollIntoView({ block: "nearest" });
  }, [report, loadError]);

  const result = useMemo(() => {
    if (!report || !item?.width || !item.height || digest?.url !== imageUrl || !digest.sha) return null;
    const uniqueName = !items.some(other => other.item_id !== item.item_id && other.name === item.name);
    return matchCvReview(report, item.name, item.relative_folder ?? "", uniqueName, digest.sha, item.width, item.height, shapes);
  }, [report, item, items, shapes, imageUrl, digest]);
  const falseNotes = result?.notes.filter(n=>n.verdict==="False") ?? [];
  const unavailable = !item?.width || !item.height || (digest?.url === imageUrl && !digest.sha);
  return <>
    <input type="file" accept=".json,application/json" aria-label="CV 判定 JSON" hidden ref={pickerRef}
      onChange={event => {
        const file = event.currentTarget.files?.[0];
        event.currentTarget.value = "";
        if (file) void read(file);
      }} />
    {(report || loadError) && <section ref={resultPanel} className="cv-review-import" aria-label="CV Image Viewer 判定">
      <div><strong>CV 判定</strong><button type="button" className="icon-button" aria-label="關閉 CV 判定"
        onClick={() => { setReport(null); setLoadError(""); }}>×</button></div>
      {loadError && <span role="alert">{loadError}</span>}
      {report && <div role="status"><small>{report.filename}</small>
        <div>{result?.message ?? (unavailable ? "原圖識別失敗。" : "正在核對原圖…")}</div>
        {result?.notes.map(n => <div key={n.index}><strong>#{n.index + 1} {n.label}</strong> · {n.verdict}{n.reason && ` · ${n.reason}`}</div>)}
        {onQueue && falseNotes.length > 0 && <button type="button" className="secondary-button"
          onClick={()=>onQueue(("複查誤判 · "+falseNotes.map(n=>"#"+(n.index+1)+" "+n.label+" "+n.reason).join("、")).slice(0,500))}>
          將本圖誤判加入專案待辦
        </button>}
      </div>}
    </section>}
  </>;
}
