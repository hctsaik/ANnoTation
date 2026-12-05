import { useEffect, useMemo, useRef, useState, type ChangeEvent, type ReactNode } from "react";
import { AnalysisImagePreview } from "./AnalysisImagePreview";
import { ItemThumbnail } from "./ItemThumbnail";
import { CONFIDENCE_BUCKETS, EMPTY_ANALYSIS_FILTERS, type AnalysisFilters, type AnalysisSample, type analyzeDataset } from "./datasetAnalysisModel";
import "./dataset-analysis.css";

const CONFIDENCE_LABELS = {
  low: "0–<50%",
  mid: "50–<70%",
  good: "70–<90%",
  high: "90–100%",
  unscored: "未計分",
};

const REVIEW_LABELS = { pending: "待審核", approved: "已核准", rejected: "已退回" };
const TRIAGE_OPTIONS = [
  { id: "pending-low", label: "待審低信心", description: "等待審核，且最低物件信心度低於 50%" },
  { id: "rejected", label: "已退回", description: "審核已退回的影像" },
  { id: "unannotated", label: "待標注", description: "尚未標注或分類，且未確認為負樣本" },
] as const;
const ANNOTATION_LABELS = {
  annotated: "有物件標注",
  classification_only: "僅有影像分類",
  negative: "已確認負樣本",
  unannotated: "未標注",
};

const PAGE_SIZE = 16;
const imageOrder = new Intl.Collator("zh-TW", { numeric: true, sensitivity: "base" });
const countFormat = new Intl.NumberFormat("zh-TW");
const confidenceFormat = new Intl.NumberFormat("zh-TW", { style: "percent", maximumFractionDigits: 2 });

type Props = {
  manifestId: string;
  result: ReturnType<typeof analyzeDataset>;
  filters: AnalysisFilters;
  onFiltersChange: (filters: AnalysisFilters) => void;
  selectedId: string;
  onInspect: (itemId: string) => void;
  onReview: (itemId?: string, showDetail?: boolean) => void;
  onExport: () => void;
  onReleaseSlice: () => void;
  onOpenData?: () => void;
  onSelectPreview: (itemId: string) => void;
  savedSlices?: ReactNode;
  active?: boolean;
  busy?: boolean;
  thumbnailRevision?: number;
  pinned?: boolean;
};

type SortKey = "image" | "shapeCount" | "confidence";
type Sort = { key: SortKey; direction: "ascending" | "descending" };

const folderLabel = (folder: string) => folder || "資料集根目錄";

export function describeAnalysisFilters(filters: AnalysisFilters): Array<{ key: keyof AnalysisFilters; label: string; value: string }> {
  const chips: ReturnType<typeof describeAnalysisFilters> = [];
  if (filters.label !== null) chips.push({ key: "label", label: "標籤", value: filters.label });
  if (filters.confidence !== "all") chips.push({ key: "confidence", label: "信心區間", value: CONFIDENCE_LABELS[filters.confidence] });
  if (filters.review !== "all") chips.push({ key: "review", label: "審核狀態", value: REVIEW_LABELS[filters.review] });
  if (filters.folder !== null) chips.push({ key: "folder", label: "來源資料夾", value: folderLabel(filters.folder) });
  const triage = TRIAGE_OPTIONS.find(({ id }) => id === filters.triage);
  if (triage) chips.push({ key: "triage", label: "快速篩選", value: triage.label });
  if (filters.query.trim()) chips.push({ key: "query", label: "搜尋", value: filters.query.trim() });
  return chips;
}

function selectValue(value: string | null) {
  return value === null ? "" : `value:${value}`;
}

function compareSamples(left: AnalysisSample, right: AnalysisSample, { key, direction }: Sort) {
  const multiplier = direction === "ascending" ? 1 : -1;
  const byImage = imageOrder.compare(left.relativePath, right.relativePath);
  if (key === "image") return multiplier * byImage;
  if (key === "shapeCount") return multiplier * (left.shapeCount - right.shapeCount) || byImage;
  if (left.minConfidence === null) return right.minConfidence === null ? byImage : 1;
  if (right.minConfidence === null) return -1;
  return multiplier * (left.minConfidence - right.minConfidence) || byImage;
}

export function DatasetAnalysis({
  manifestId, result, filters, onFiltersChange, selectedId, onInspect, onReview, onExport, onReleaseSlice,
  onOpenData, onSelectPreview, savedSlices, active = true, busy = false, thumbnailRevision = 0, pinned = false,
}: Props) {
  const { samples, classDistribution, histogram, folders, summary, triageCounts } = result;
  const [unit, setUnit] = useState<"imageCount" | "objectCount">("imageCount");
  const [sort, setSort] = useState<Sort>({ key: "image", direction: "ascending" });
  const [pagination, setPagination] = useState<{ manifestId: string; selectedId: string; page: number }>();
  const [previewOpen, setPreviewOpen] = useState(false);
  const searchInput = useRef<HTMLInputElement>(null);

  const classes = useMemo(() => [...classDistribution].sort((left, right) => right[unit] - left[unit] || imageOrder.compare(left.label, right.label)), [classDistribution, unit]);
  const rows = useMemo(() => [...samples].sort((left, right) => compareSamples(left, right, sort)), [samples, sort]);
  const chips = describeAnalysisFilters(filters);
  const visibleChips = chips.filter(({ key }) => key !== "query");
  const labelScale = classes[0]?.[unit] || 1;
  const scoredBuckets = CONFIDENCE_BUCKETS.filter((bucket) => bucket !== "unscored");
  const binScale = Math.max(1, ...scoredBuckets.map((bucket) => histogram[bucket]));
  const selectedIndex = rows.findIndex((sample) => sample.item.item_id === selectedId);
  const selectedSample = rows[selectedIndex] ?? rows[0];
  const selectedSampleId = selectedSample?.item.item_id;
  const lastPage = Math.max(0, Math.ceil(rows.length / PAGE_SIZE) - 1);
  const page = pagination?.manifestId === manifestId && pagination.selectedId === selectedId
    ? Math.min(pagination.page, lastPage)
    : Math.floor(Math.max(0, selectedIndex) / PAGE_SIZE);
  const firstRow = page * PAGE_SIZE;
  const visibleRows = rows.slice(firstRow, firstRow + PAGE_SIZE);

  useEffect(() => {
    if (!active || previewOpen) return;
    function focusSearch(event: KeyboardEvent) {
      if (!searchInput.current || event.defaultPrevented || event.isComposing || event.altKey || event.shiftKey || event.repeat) return;
      if (event.target instanceof Element && event.target.closest("dialog")) return;
      const commandK = (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k";
      const slash = event.key === "/" && !event.ctrlKey && !event.metaKey &&
        !(event.target instanceof HTMLElement && (event.target.closest("input, textarea, select, [contenteditable]") || event.target.isContentEditable));
      if (!commandK && !slash) return;
      event.preventDefault();
      searchInput.current.focus();
      searchInput.current.select();
    }
    window.addEventListener("keydown", focusSearch);
    return () => window.removeEventListener("keydown", focusSearch);
  }, [active, previewOpen]);

  function setPage(nextPage: number, pageSelection = selectedId) {
    setPagination({ manifestId, selectedId: pageSelection, page: nextPage });
  }

  function applyFilters(nextFilters: AnalysisFilters) {
    setPreviewOpen(false);
    setPage(0);
    onFiltersChange(nextFilters);
  }

  function setFilter<K extends keyof AnalysisFilters>(key: K, value: AnalysisFilters[K]) {
    applyFilters({ ...filters, [key]: value });
  }

  function toggleSort(key: SortKey) {
    const direction = sort.key === key && sort.direction === "ascending" ? "descending" : "ascending";
    setSort({ key, direction });
    setPagination(undefined);
  }

  function sortHeading(key: SortKey, label: string) {
    const direction = sort.key === key ? sort.direction : undefined;
    return <th scope="col" aria-sort={direction}>
      <button className="analysis-sort-button" type="button" aria-label={`依${label}排序`} onClick={() => toggleSort(key)}>
        {label} <span aria-hidden="true">{direction === "ascending" ? "↑" : direction === "descending" ? "↓" : "↕"}</span>
      </button>
    </th>;
  }

  function setTextFilter(key: "label" | "folder", event: ChangeEvent<HTMLSelectElement>) {
    const { value } = event.target;
    setFilter(key, value ? value.slice("value:".length) : null);
  }

  function selectPreview(itemId: string) {
    // Lock the current table page so the opening row can receive focus again after previewing other results.
    setPage(page, itemId);
    onSelectPreview(itemId);
  }

  function openPreview(itemId: string) {
    selectPreview(itemId);
    setPreviewOpen(true);
  }

  return <>
    <section className="dataset-analysis" aria-labelledby="dataset-analysis-title">
      <div className="analysis-heading">
        <h1 id="dataset-analysis-title">資料分析</h1>
        {manifestId && <button className="analysis-button analysis-button-primary" type="button" disabled={busy || !selectedSampleId} onClick={() => onReview(selectedSampleId)}>審核這批影像 <span aria-hidden="true">→</span></button>}
      </div>

      {!manifestId ? <div className="analysis-surface analysis-empty">
        <h2>選擇資料集以開始分析</h2>
        {onOpenData && <button className="analysis-button analysis-button-primary" type="button" onClick={onOpenData}>開啟資料來源</button>}
      </div> : <>
        <dl className="analysis-summary analysis-surface" aria-label="目前樣本概要">
          <div><dt>影像</dt><dd>{countFormat.format(summary.total)}</dd></div>
          <div><dt>有物件標注</dt><dd>{countFormat.format(summary.withObjects)}</dd></div>
          <div><dt>待審核</dt><dd>{countFormat.format(summary.pending)}</dd></div>
          <div><dt>已確認負樣本</dt><dd>{countFormat.format(summary.negative)}</dd></div>
        </dl>

        <section className="analysis-triage" aria-labelledby="analysis-triage-title">
          <h2 id="analysis-triage-title">快速篩選</h2>
          <div className="analysis-triage-options">
            {TRIAGE_OPTIONS.map(({ id, label, description }) => {
              const count = triageCounts[id];
              const selected = filters.triage === id;
              return <button className="analysis-button analysis-triage-option" data-triage={id} key={id} type="button"
                aria-pressed={selected} title={description} disabled={busy || (!count && !selected)}
                aria-label={`${label} ${countFormat.format(count)} 張影像`} onClick={() => setFilter("triage", selected ? "all" : id)}>
                {label}<span className="analysis-triage-count">{countFormat.format(count)}</span>
              </button>;
            })}
          </div>
        </section>

        <div className="analysis-chart-grid">
          <section className="analysis-surface analysis-chart" aria-labelledby="analysis-classes-title">
            <div className="analysis-chart-heading">
              <div><h2 id="analysis-classes-title">標籤分布</h2><p>{unit === "imageCount" ? "含各標籤的不同影像" : "每個標籤的物件標注數"}</p></div>
              <div className="analysis-unit" role="group" aria-label="標籤統計單位">
                <button type="button" aria-pressed={unit === "imageCount"} onClick={() => setUnit("imageCount")}>影像數</button>
                <button type="button" aria-pressed={unit === "objectCount"} onClick={() => setUnit("objectCount")}>物件數</button>
              </div>
            </div>
            {classes.length ? <div className="analysis-bars" role="group" aria-label="可篩選的標籤長條圖">
              {classes.map((row) => <button className="analysis-bar" aria-pressed={filters.label === row.label} key={row.label} type="button"
                aria-label={`${row.label} ${countFormat.format(row[unit])} ${unit === "imageCount" ? "張影像" : "個物件"}`} title={row.label}
                onClick={() => setFilter("label", filters.label === row.label ? null : row.label)}>
                <span className="analysis-bar-label">{row.label}</span>
                <span className="analysis-bar-track" aria-hidden="true"><span style={{ width: `${100 * row[unit] / labelScale}%` }} /></span>
                <span className="analysis-chart-count">{countFormat.format(row[unit])}</span>
              </button>)}
            </div> : <p className="analysis-chart-empty">目前沒有標籤紀錄。</p>}
          </section>

          <section className="analysis-surface analysis-chart" aria-labelledby="analysis-confidence-title">
            <div className="analysis-chart-heading"><div><h2 id="analysis-confidence-title">模型信心分布</h2><p>依每張影像最低的物件信心度分組</p></div></div>
            <div className="analysis-bins" role="group" aria-label="可篩選的模型信心區間">
              {scoredBuckets.map((bucket) => <button className="analysis-bin" aria-pressed={filters.confidence === bucket} key={bucket} type="button"
                aria-label={`${CONFIDENCE_LABELS[bucket]} ${countFormat.format(histogram[bucket])} 張影像`}
                onClick={() => setFilter("confidence", filters.confidence === bucket ? "all" : bucket)}>
                <span className="analysis-chart-count">{countFormat.format(histogram[bucket])}</span>
                <span className="analysis-bin-track" aria-hidden="true"><span style={{ height: `${100 * histogram[bucket] / binScale}%` }} /></span>
                <span>{CONFIDENCE_LABELS[bucket]}</span>
              </button>)}
            </div>
            <div className="analysis-unscored">
              <button className="analysis-button" type="button" aria-pressed={filters.confidence === "unscored"}
                onClick={() => setFilter("confidence", filters.confidence === "unscored" ? "all" : "unscored")}>
                未計分 <span className="analysis-chart-count">{countFormat.format(histogram.unscored)}</span> 張
              </button>
            </div>
          </section>
        </div>

        <section className="analysis-results" aria-labelledby="analysis-results-title">
          <div className="analysis-results-heading">
            <div><h2 id="analysis-results-title">影像樣本</h2><p role="status">{countFormat.format(rows.length)} 張影像{pinned ? " · 已保留原批次" : ""}</p></div>
            <div className="analysis-actions">
              <button className="analysis-button analysis-annotate-button" type="button" title={selectedSample?.relativePath}
                disabled={busy || !selectedSampleId} onClick={() => { if (selectedSampleId) onInspect(selectedSampleId); }}>標注所選影像</button>
              <button className="analysis-button" type="button" disabled={busy || !rows.length} onClick={onExport}>匯出分析 CSV</button>
              {savedSlices}
            </div>
          </div>
          <div className="analysis-filters" role="group" aria-label="影像篩選">
            <div className="analysis-search">
              <label htmlFor="analysis-image-search">搜尋影像</label>
              <div className="analysis-search-control">
                <input id="analysis-image-search" ref={searchInput} type="search" value={filters.query} placeholder="檔名、路徑或標籤…"
                  title="可依檔名、相對路徑、影像 ID、標籤或分類搜尋"
                  aria-keyshortcuts="Control+K Meta+K /" onChange={(event) => setFilter("query", event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Escape" && !event.nativeEvent.isComposing && filters.query) {
                      event.preventDefault();
                      setFilter("query", "");
                    }
                  }} />
                {filters.query ? <button className="analysis-search-clear" type="button" aria-label="清除影像搜尋" onClick={() => {
                  setFilter("query", "");
                  searchInput.current?.focus();
                }}>×</button> : <kbd aria-hidden="true">/</kbd>}
              </div>
            </div>
            <label>標籤<select value={selectValue(filters.label)} onChange={(event) => setTextFilter("label", event)}>
              <option value="">所有標籤</option>
              {classDistribution.map(({ label }) => <option key={label} value={selectValue(label)}>{label}</option>)}
            </select></label>
            <label>信心區間<select value={filters.confidence} onChange={(event) => setFilter("confidence", event.target.value as AnalysisFilters["confidence"])}>
              <option value="all">所有區間</option>
              {CONFIDENCE_BUCKETS.map((bucket) => <option key={bucket} value={bucket}>{CONFIDENCE_LABELS[bucket]}</option>)}
            </select></label>
            <label>審核狀態<select value={filters.review} onChange={(event) => setFilter("review", event.target.value as AnalysisFilters["review"])}>
              <option value="all">所有狀態</option>
              {Object.entries(REVIEW_LABELS).map(([status, label]) => <option key={status} value={status}>{label}</option>)}
            </select></label>
            <label>來源資料夾<select value={selectValue(filters.folder)} onChange={(event) => setTextFilter("folder", event)}>
              <option value="">所有來源</option>
              {folders.map(({ folder }) => <option key={folder} value={selectValue(folder)}>{folderLabel(folder)}</option>)}
            </select></label>
          </div>

          {(visibleChips.length > 0 || pinned) && <div className="analysis-chips" role="group" aria-label="目前篩選">
            {visibleChips.map(({ key, label, value }) => <button className="analysis-button analysis-chip" type="button" key={key}
              aria-label={`移除${label}篩選：${value}`} onClick={() => setFilter(key, EMPTY_ANALYSIS_FILTERS[key])}>{value} <span aria-hidden="true">×</span></button>)}
            {chips.length > 1 && <button className="analysis-button analysis-text-button" type="button" onClick={() => applyFilters(EMPTY_ANALYSIS_FILTERS)}>清除篩選</button>}
            {pinned && <>
              <span className="analysis-muted">圖表已依目前資料更新</span>
              <button className="analysis-button analysis-text-button" type="button" onClick={() => { setPage(0); onReleaseSlice(); }}>重新套用篩選</button>
            </>}
          </div>}

          <div className="analysis-surface analysis-table-card">
            <div className="analysis-table-scroll" role="region" aria-label="影像樣本表，可橫向捲動" tabIndex={0}>
              <table aria-labelledby="analysis-results-title">
                <thead><tr>
                  {sortHeading("image", "影像")}
                  <th scope="col">標籤</th>
                  {sortHeading("shapeCount", "物件數")}
                  {sortHeading("confidence", "最低信心")}
                  <th scope="col">審核</th>
                </tr></thead>
                <tbody>
                  {visibleRows.map(({ item, relativePath, labels, shapeCount, minConfidence, annotationStatus, reviewStatus }) => <tr key={item.item_id} className={item.item_id === selectedSampleId ? "analysis-selected-row" : undefined}>
                    <td><button className="analysis-image-button" type="button" title={relativePath} aria-label={`預覽影像 ${relativePath}`} aria-current={item.item_id === selectedSampleId ? "true" : undefined} aria-haspopup="dialog" disabled={busy} onClick={(event) => {
                      event.currentTarget.focus({ preventScroll: true });
                      openPreview(item.item_id);
                    }}>
                      <ItemThumbnail key={`${manifestId}:${item.item_id}:${thumbnailRevision}`} manifestId={manifestId} itemId={item.item_id} />
                      <span><strong>{item.name}</strong>{item.relative_folder && <small>{item.relative_folder}</small>}</span>
                    </button></td>
                    <td>{labels.length ? <span className="analysis-row-tags" title={labels.join("、")}>{labels.slice(0, 3).join("、")}{labels.length > 3 && ` +${labels.length - 3}`}</span> : <span className="analysis-muted">{ANNOTATION_LABELS[annotationStatus]}</span>}</td>
                    <td className="analysis-numeric">{countFormat.format(shapeCount)}</td>
                    <td className={`analysis-numeric${minConfidence === null ? " analysis-muted" : ""}`}>{minConfidence === null ? "未計分" : confidenceFormat.format(minConfidence)}</td>
                    <td><span className={`analysis-review-state analysis-review-${reviewStatus}`}>{REVIEW_LABELS[reviewStatus]}</span></td>
                  </tr>)}
                  {!visibleRows.length && <tr><td className="analysis-table-empty" colSpan={5}>{chips.length ? "沒有符合篩選條件的影像。" : pinned ? "原批次目前沒有可用影像。" : "此資料集目前沒有影像。"}</td></tr>}
                </tbody>
              </table>
            </div>
            {rows.length > PAGE_SIZE && <div className="analysis-pagination">
              <span>第 {countFormat.format(firstRow + 1)}–{countFormat.format(firstRow + visibleRows.length)} 筆，共 {countFormat.format(rows.length)} 筆</span>
              <div className="analysis-actions" role="group" aria-label="影像樣本分頁">
                <button className="analysis-button" type="button" disabled={!page} onClick={() => setPage(page - 1)}>上一頁</button>
                <button className="analysis-button" type="button" disabled={page >= lastPage} onClick={() => setPage(page + 1)}>下一頁</button>
              </div>
            </div>}
          </div>
        </section>
      </>}
    </section>
    {active && previewOpen && selectedSampleId && <AnalysisImagePreview manifestId={manifestId} items={rows} selectedId={selectedSampleId}
      onSelect={selectPreview} onClose={() => setPreviewOpen(false)} onInspect={(itemId) => {
        setPreviewOpen(false);
        onInspect(itemId);
      }} onReview={(itemId) => {
        setPreviewOpen(false);
        onReview(itemId, true);
      }} />}
  </>;
}
