import { useEffect, useRef, useState } from "react";
import { api, type Recipe, type RecipeTrace } from "./api";
import type { ExtensionAccessList } from "./ExtensionPanel";

export type RecipeTarget = { item: string; revision: string; width?: number | null; height?: number | null };
type Output = { url: string; trace: RecipeTrace; digest?: string | null };
const size = (value: number[]) => value.join(" × ");

export function RecipeOutput({ manifest, target, recipe, access, labels }: {
  manifest: string; target: RecipeTarget; recipe: Recipe; access: ExtensionAccessList; labels: string[];
}) {
  const [result, setResult] = useState<Output>();
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const controller = useRef<AbortController | null>(null);
  const sequence = useRef(0);
  const url = useRef("");
  function reset() {
    controller.current?.abort();
    if (url.current) URL.revokeObjectURL(url.current);
    url.current = "";
  }
  // Never run a Python step automatically just to audit its output.
  useEffect(() => {
    setResult(undefined);
    setPending(false);
    setError("");
    return reset;
  }, [manifest, target.item, target.revision, recipe, access]);

  async function inspect() {
    reset();
    setResult(undefined);
    setError("");
    setPending(true);
    const request = new AbortController();
    controller.current = request;
    try {
      const {blob, trace, digest} = await api.previewEnhancement(manifest, target.item, target.revision,
        recipe, ++sequence.current, request.signal, access, "output");
      if (request.signal.aborted) return;
      if (!trace || trace.schema !== recipe.schema || trace.steps.length !== recipe.steps.length ||
          trace.steps.some((s, i) => s.op !== recipe.steps[i].op || s.enabled !== recipe.steps[i].enabled ||
            s.version !== (recipe.steps[i].version ?? 1))) {
        throw new Error("運算明細與目前配方不符，請重新載入。");
      }
      url.current = URL.createObjectURL(blob);
      setResult({ url: url.current, trace, digest });
    } catch (reason) {
      if (!request.signal.aborted) setError(reason instanceof Error ? reason.message : "無法核對配方輸出。");
    } finally {
      if (!request.signal.aborted) setPending(false);
    }
  }

  return <div className="recipe-audit">
    {pending ? <button className="quiet-button" type="button" onClick={() => {
      reset();
      setPending(false);
    }}>取消核對</button> :
      <button className="quiet-button" type="button" onClick={inspect}>核對配方輸出</button>}
    {error && <small role="alert">{error}</small>}
    {result && <section aria-label="配方輸出明細">
      <img src={result.url} alt="配方輸出預覽" />
      <strong>{size(result.trace.input_size)} → {size(result.trace.output_size)} px</strong>
      <small>{result.trace.channels} · {result.trace.bit_depth}-bit · {result.trace.algorithm}</small>
      <small>畫布保留原圖座標。要用於推論，請保存後在 AI 預標注選擇「推論輸入」。</small>
      <details>
        <summary>檢查各步驟與座標</summary>
        <small>原檔 {size(result.trace.raw_size)} · {result.trace.source_mode} · EXIF {result.trace.exif_orientation}</small>
        {result.trace.steps.map((s, i) => <div key={i}>
          <strong>{i+1}. {labels[i]} · v{s.version}{!s.enabled && "（停用）"}</strong>
          <span>{size(s.input_size)} → {size(s.output_size)}</span>
          {s.enabled && <small>{s.formula} · {s.quantization}</small>}
        </div>)}
        <small>有效範圍 [{result.trace.valid_box.join(", ")})</small>
        <small>畫布至輸出 [{result.trace.affine.join(", ")}]</small>
        <small>畫布至原檔 [{result.trace.displayed_to_raw.join(", ")}]</small>
        {result.digest && <small>SHA-256 {result.digest}</small>}
      </details>
    </section>}
  </div>;
}
