import { useLayoutEffect, useId, useState, type KeyboardEvent } from "react";
import "./confidence-filter.css";

export type ConfidenceFilterMode = "all" | "percentile" | "threshold" | "range" | "unscored";

type Props = {
  mode: ConfidenceFilterMode;
  /** Percentage of scored images, from 0 to 100. */
  percentile: number;
  /** Object score threshold, as a percentage from 0 to 100. */
  threshold: number;
  /** Inclusive object-score range, expressed as percentages from 0 to 100. */
  rangeMin: number;
  rangeMax: number;
  sortLowest: boolean;
  matchingCount: number;
  scoredCount: number;
  unscoredCount: number;
  /** Lowest-percentile cutoff, as an object score between 0 and 1. */
  cutoff?: number | null;
  /** Prevent changes while workspace settings are being restored. */
  disabled?: boolean;
  onModeChange: (value: ConfidenceFilterMode) => void;
  onPercentileChange: (value: number) => void;
  onThresholdChange: (value: number) => void;
  onRangeChange: (minimum: number, maximum: number) => void;
  onSortLowestChange: (value: boolean) => void;
};

function formatScore(score: number) {
  return new Intl.NumberFormat("zh-TW", { maximumFractionDigits: 1 }).format(score * 100);
}

export function ConfidenceFilter({
  mode, percentile, threshold, rangeMin, rangeMax, sortLowest, matchingCount, scoredCount, unscoredCount, cutoff, disabled = false,
  onModeChange, onPercentileChange, onThresholdChange, onRangeChange, onSortLowestChange,
}: Props) {
  const inputId = useId();
  const rangeMinId = useId();
  const rangeMaxId = useId();
  const explanationId = useId();
  const currentNumber = mode === "percentile" ? percentile : threshold;
  const [draft, setDraft] = useState(String(currentNumber));
  const [invalid, setInvalid] = useState(false);
  const [rangeMinDraft, setRangeMinDraft] = useState(String(rangeMin));
  const [rangeMaxDraft, setRangeMaxDraft] = useState(String(rangeMax));

  useLayoutEffect(() => {
    setDraft(String(currentNumber));
    setInvalid(false);
  }, [currentNumber, mode]);

  useLayoutEffect(() => {
    setRangeMinDraft(String(rangeMin));
    setRangeMaxDraft(String(rangeMax));
  }, [rangeMin, rangeMax, mode]);

  function changeNumber(value: string) {
    setDraft(value);
    const parsed = Number(value);
    const valid = value.trim() !== "" && Number.isFinite(parsed) && parsed >= 0 && parsed <= 100;
    setInvalid(!valid);
    if (!valid) return;
    if (mode === "percentile") onPercentileChange(parsed);
    if (mode === "threshold") onThresholdChange(parsed);
  }

  function parseRangeValue(value: string): number | null {
    const parsed = Number(value);
    return value.trim() !== "" && Number.isFinite(parsed) && parsed >= 0 && parsed <= 100 ? parsed : null;
  }
  const parsedRangeMin = parseRangeValue(rangeMinDraft);
  const parsedRangeMax = parseRangeValue(rangeMaxDraft);
  const rangeNumbersInvalid = parsedRangeMin === null || parsedRangeMax === null;
  const rangeOrderInvalid = !rangeNumbersInvalid && parsedRangeMin > parsedRangeMax;
  const rangeInvalid = mode === "range" && (rangeNumbersInvalid || rangeOrderInvalid);
  const rangeDirty = parsedRangeMin !== rangeMin || parsedRangeMax !== rangeMax;

  function changeRange(minimum: string, maximum: string) {
    setRangeMinDraft(minimum);
    setRangeMaxDraft(maximum);
  }

  function applyRange() {
    // Apply both boundaries atomically. Typing intermediate digits must not
    // change the active queue or persist an unintended partial value.
    if (!disabled && parsedRangeMin !== null && parsedRangeMax !== null && parsedRangeMin <= parsedRangeMax && rangeDirty) {
      onRangeChange(parsedRangeMin, parsedRangeMax);
    }
  }

  function onRangeKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === "Enter" && !event.nativeEvent.isComposing) {
      event.preventDefault();
      applyRange();
    }
  }

  return <section className="confidence-filter" aria-label="物件模型分數篩選">
    <div className="confidence-filter-row">
      <select aria-label="物件模型分數" value={mode} disabled={disabled} onChange={(event) => onModeChange(event.target.value as ConfidenceFilterMode)}>
        <option value="all">全部分數</option>
        <option value="percentile">最低比例的影像</option>
        <option value="threshold">低於指定分數</option>
        <option value="range">指定分數區間</option>
        <option value="unscored">沒有分數</option>
      </select>
      <select aria-label="物件分數排序" value={sortLowest ? "lowest" : "original"} disabled={disabled}
        onChange={(event) => onSortLowestChange(event.target.value === "lowest")}>
        <option value="original">原始順序</option>
        <option value="lowest">{mode === "range" ? "區間內最低分優先" : "最低分優先"}</option>
      </select>
    </div>
    {(mode === "percentile" || mode === "threshold") && <div className="confidence-filter-value">
      <label htmlFor={inputId}>{mode === "percentile" ? "最低影像比例" : "分數門檻"}</label>
      <span className="confidence-filter-number"><input id={inputId} type="number" inputMode="decimal"
        min={0} max={100} step="any" value={draft} disabled={disabled} aria-invalid={invalid} aria-describedby={explanationId}
        onChange={(event) => changeNumber(event.target.value)}
        onBlur={() => { if (invalid) { setDraft(String(currentNumber)); setInvalid(false); } }} /><span aria-hidden="true">%</span></span>
    </div>}
    {mode === "range" && <div className="confidence-filter-range">
      <label htmlFor={rangeMinId}>區間下限</label>
      <span className="confidence-filter-number"><input id={rangeMinId} type="number" inputMode="decimal"
        min={0} max={100} step="any" value={rangeMinDraft} disabled={disabled} aria-invalid={rangeInvalid}
        aria-describedby={explanationId} onChange={(event) => changeRange(event.target.value, rangeMaxDraft)} onKeyDown={onRangeKeyDown} /><span aria-hidden="true">%</span></span>
      <span aria-hidden="true">至</span>
      <label htmlFor={rangeMaxId}>區間上限</label>
      <span className="confidence-filter-number"><input id={rangeMaxId} type="number" inputMode="decimal"
        min={0} max={100} step="any" value={rangeMaxDraft} disabled={disabled} aria-invalid={rangeInvalid}
        aria-describedby={explanationId} onChange={(event) => changeRange(rangeMinDraft, event.target.value)} onKeyDown={onRangeKeyDown} /><span aria-hidden="true">%</span></span>
      <button className="quiet-button confidence-filter-apply" type="button" disabled={disabled || rangeInvalid || !rangeDirty}
        onClick={applyRange}>套用區間</button>
    </div>}
    <div className="confidence-filter-summary" aria-live="polite">
      符合 {matchingCount.toLocaleString()} 張 · 有分數 {scoredCount.toLocaleString()} 張 · 無分數 {unscoredCount.toLocaleString()} 張
    </div>
    <div id={explanationId} className="confidence-filter-help" aria-live="polite">
      {invalid ? "請輸入 0 到 100 的數字。" : rangeInvalid
        ? <>{rangeNumbersInvalid ? "請輸入 0 到 100 的數字。" : "區間下限不可高於上限。"} 未套用此輸入，目前仍使用 {rangeMin}%～{rangeMax}%。</>
        : <>
        {scoredCount === 0 && "目前沒有物件分數，可先執行 AI 預標注或匯入含分數的標註。"}
        {mode === "unscored" && "影像沒有任何有效的物件分數；空白影像也會列出。"}
        {scoredCount > 0 && mode === "percentile" && <>以搜尋及其他篩選後的有分數影像為基數，依每張圖的最低物件分數挑選；同分會一併納入。{cutoff != null && <> 目前分界 {formatScore(cutoff)}%。</>}</>}
        {scoredCount > 0 && mode === "threshold" && "任一有分數的物件低於門檻即符合；無分數不視為 0%。"}
        {mode === "range" && <>{rangeDirty && <>尚未套用輸入，目前仍使用 {rangeMin}%～{rangeMax}%。</>}任一有分數物件落在區間即符合（含上下限）；無分數不列入。{sortLowest && "依區間內最低分排序。"}</>}
      </>}
    </div>
    {mode === "range" && <details className="confidence-filter-details">
      <summary>分數與警報說明</summary>
      <p>僅篩選已儲存或已套用的標註，不會變更實際警報；低於模型推論門檻而遭過濾的預測不會出現。</p>
    </details>}
  </section>;
}
