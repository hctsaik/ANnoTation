import { useState } from "react";
import { suggestions, type Decisions, type ModelPreview } from "./modelPreview";

type Target = { item: string; id: string };
type Props = {
  preview: ModelPreview;
  decisions: Decisions;
  active: Target;
  defaults: [number, number];
  threshold: number;
  disabled: boolean;
  jump: (candidate: Target) => void;
  mark: (candidates: Target[]) => void;
};

// Work from unrounded scores. A score of .59999 must not be treated as .60.
export function ScoreReview({ preview, decisions, active, defaults, threshold, disabled, jump, mark }: Props) {
  const [low, setLow] = useState(String(defaults[0]));
  const [high, setHigh] = useState(String(defaults[1]));
  const min = Number(low)/100, max = Number(high)/100;
  const valid = low !== "" && high !== "" && 0 <= min && min <= max && max <= 1;
  const pending = preview.items.flatMap(row => row.status !== "ready" ? [] : suggestions(row).flatMap(c => {
    const id = c.candidate_id;
    if (typeof id !== "string") return [];
    const state = decisions.rows?.[row.item_id]?.[id];
    return state && state !== "pending" ? [] : [{ item: row.item_id, id, score: c.score }];
  }));
  const band = pending.filter(c => typeof c.score === "number" && c.score >= min && c.score <= max);
  const above = pending.filter(c => typeof c.score === "number" && c.score > max && c.score <= 1);
  const index = band.findIndex(c => c.id === active.id && c.item === active.item);
  const incomplete = min < threshold || preview.items.some(row => row.candidate_floor != null && row.candidate_floor > min);
  return <fieldset className="review-band" disabled={disabled}>
    <legend>本批候選 · 分數複查</legend>
    <div className="review-limits">
      <input aria-label="複查下限百分比" type="number" min={0} max={100} step="any" value={low} onChange={e=>setLow(e.target.value)}/>%
      <span>至</span>
      <input aria-label="複查上限百分比" type="number" min={0} max={100} step="any" value={high} onChange={e=>setHigh(e.target.value)}/>%
    </div>
    {!valid ? <small role="alert">請輸入 0 到 100 的區間，下限不可大於上限。</small> : <>
      <small role="status">區間內待確認 {band.length} 個，含上下限。只計入已顯示候選。</small>
      {incomplete && <small>此區間可能缺少低分候選。請把顯示門檻調至 {low}% 或以下，再重新預覽。</small>}
      <button type="button" disabled={!band.length} onClick={()=>jump(band[(index+1)%band.length])}>查看區間下一個</button>
      <button type="button" disabled={!above.length} onClick={()=>mark(above)}>勾選高於 {high}% 的待確認候選（{above.length}）</button>
      <small>勾選後仍需套用。已拒絕與未評分的候選不會被勾選。</small>
    </>}
  </fieldset>;
}
