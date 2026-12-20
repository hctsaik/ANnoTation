import { preferences } from "./preferences";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { ConfidenceOptions } from "./confidenceFilter";
import { WORK_STATES, type Item } from "./types";

export type StudioMode = "label" | "review" | "explore";
export type Region = [number, number, number, number];
export type StudioFilters = {
  status: string;
  classification: string;
  label: string;
  confidence: ConfidenceOptions;
};
type Saved = { name: string; value: StudioFilters };
const statuses: Record<string, string> = { ...WORK_STATES, pending: "待標注", annotated: "已標注", unclassified: "未分類", classified: "已分類" };

function presets(key: string): Saved[] {
  try {
    const stored = JSON.parse(preferences.getItem(key) || "[]");
    if (!Array.isArray(stored)) return [];
    return stored.filter(({ name, value }) => {
      const c = value?.confidence;
      return typeof name === "string" && typeof value?.classification === "string" && typeof value.label === "string" &&
        (value.status === "all" || Object.hasOwn(statuses, value.status)) &&
        ["all", "percentile", "threshold", "unscored", "range"].includes(c?.mode) && typeof c.sortLowest === "boolean" &&
        [c.threshold, c.percentile, c.rangeMin ?? 40, c.rangeMax ?? 60].every(n => Number.isFinite(n) && n >= 0 && n <= 100)
        && (c.rangeMin ?? 40) <= (c.rangeMax ?? 60);
    });
  } catch { return []; }
}

export function StudioFiltersPanel({ manifestId, children, filters, setFilters, open, onOpen, ready, labels, classes, items, explore, rememberActive = false }: {
  manifestId: string; children: ReactNode; filters: StudioFilters; setFilters: (value: StudioFilters) => void;
  open: boolean; onOpen: (value: boolean) => void; ready: boolean; labels: string[]; classes: string[]; items: Item[]; explore: boolean;
  rememberActive?: boolean;
}) {
  const key = "annotation-queue-v1:" + manifestId;
  const [saved, setSaved] = useState(() => presets(key));
  const [name, setName] = useState("");
  const [error, setError] = useState("");
  const { status, classification, label, confidence: c } = filters;
  const last = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!rememberActive || !ready || !manifestId || !preferences.available) return;
    const key = "annotation-filters-v1:" + manifestId;
    const current = JSON.stringify({ status, classification, label });
    if (last.current === current) return;
    if (last.current === undefined) {
      // Confidence is loaded by the existing per-folder API. Never overwrite it
      // with a preset when resuming the other filters.
      last.current = current;
      try {
        const previous = JSON.parse(preferences.getItem(key) || "null");
        if (previous && (previous.status === "all" || Object.hasOwn(statuses, previous.status)) &&
          (previous.classification === "all" || previous.classification === "unclassified" || classes.includes(previous.classification)) &&
          (previous.label === "all" || labels.includes(previous.label))) {
          if (previous.status !== status || previous.classification !== classification || previous.label !== label) {
            setFilters({ status: previous.status, classification: previous.classification, label: previous.label, confidence: c });
          }
        }
      } catch { setError("上次的篩選無法讀取，請重新選擇。"); }
      return;
    }
    last.current = current;
    preferences.setItem(key, current);
  }, [manifestId, rememberActive, ready, status, classification, label, classes, labels, c, setFilters]);
  const score = { all: "", threshold: "< " + c.threshold + "%", percentile: "最低 " + c.percentile + "%",
    range: (c.rangeMin ?? 40) + "–" + (c.rangeMax ?? 60) + "%", unscored: "無分數" }[c.mode];
  const chips: [string, Partial<StudioFilters>][] = [
    [statuses[status], { status: "all" }],
    [classification === "all" ? "" : classification === "unclassified" ? "尚未分類" : classification, { classification: "all" }],
    [label === "all" ? "" : label, { label: "all" }],
    [score, { confidence: { ...c, mode: "all" } }],
    [c.sortLowest ? "最低分優先" : "", { confidence: { ...c, sortLowest: false } }],
  ];
  const bins = useMemo(() => {
    const counts = Array<number>(10).fill(0);
    if (explore) for (const item of items) for (const shape of item.shapes ?? []) {
      if (label !== "all" && shape?.label !== label) continue;
      const score = shape?.score;
      if (typeof score !== "number" || !(score >= 0 && score <= 1)) continue;
      // Match the same inclusive bounds as the score filter, including exact deciles.
      const slot = Math.min(9, Math.floor(score * 10));
      counts[slot]++;
      if (slot && score === slot / 10) counts[slot - 1]++;
    }
    return counts;
  }, [items, explore, label]);
  function store(next: Saved[]) {
    try { preferences.setItem(key, JSON.stringify(next)); setSaved(next); setName(""); setError(""); }
    catch { setError("無法儲存篩選，請檢查本機儲存空間。"); }
  }
  return <div className="studio-filters">
    <button className="filter-toggle" type="button" aria-expanded={open} aria-controls="studio-filter-options" onClick={() => onOpen(!open)}>
      <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
        <path d="M1 4h4m3 0h7M1 12h7m3 0h4"/><circle cx="6.5" cy="4" r="1.6"/><circle cx="9.5" cy="12" r="1.6"/>
      </svg>篩選與排序<span aria-hidden="true">{open ? "−" : "＋"}</span>
    </button>
    <div className="filter-chips">{chips.map(([text, patch], index) => text &&
      <button key={index} type="button" aria-label={"移除篩選 " + text} disabled={!ready} onClick={() => setFilters({ ...filters, ...patch })}>{text} ×</button>)}</div>
    <div id="studio-filter-options" hidden={!open}>
      {explore && <div className="score-bins">
        <strong>物件分數分布</strong>
        <div aria-label="已存物件分數分布">{bins.map((n, i) => <button key={i} type="button" disabled={!n || !ready}
          aria-pressed={c.mode === "range" && i * 10 >= (c.rangeMin ?? 40) && (i+1) * 10 <= (c.rangeMax ?? 60)}
          aria-label={`${i * 10} 至 ${(i + 1) * 10}% · ${n} 個物件`} title={`${i * 10}–${(i + 1) * 10}% · ${n} 個`}
          onClick={() => setFilters({ ...filters, confidence: { ...c, mode: "range", rangeMin: i * 10, rangeMax: (i + 1) * 10 } })}>
          <i style={{ height: Math.max(3, n / Math.max(...bins, 1) * 100) + "%" }} /></button>)}</div>
        <small><span>0%</span><span>50%</span><span>100%</span></small>
        <p>含上下限，邊界分數計入相鄰兩區。僅統計已存物件，無法判定實際漏報。</p>
      </div>}
      {children}
      <div className="secondary-filters"><select aria-label="物件類別篩選" value={label} onChange={e => setFilters({ ...filters, label: e.target.value })}>
        <option value="all">全部物件類別</option>{labels.map(l => <option key={l}>{l}</option>)}
      </select></div>
      <div className="filter-presets">
        <input placeholder="命名篩選組合" maxLength={32} aria-label="篩選組合名稱" value={name} onChange={e => setName(e.target.value)} />
        <button type="button" className="text-action" disabled={!ready || !name.trim()} onClick={() =>
          store([{ name: name.trim(), value: filters }, ...saved.filter(item => item.name !== name.trim())])}>
          {saved.some(item => item.name === name.trim()) ? "更新" : "儲存"}</button>
        {saved.map(item => <div key={item.name}>
          <button type="button" disabled={!ready} onClick={() => {
            const { classification, label } = item.value;
            if ((label !== "all" && !labels.includes(label)) ||
              (!["all","unclassified"].includes(classification) && !classes.includes(classification))) {
              setError("這組篩選的類別已變更，請重新設定。"); return;
            }
            setError(""); setFilters(item.value); onOpen(false);
          }}>{item.name}</button>
          <button type="button" aria-label={"刪除篩選組合 " + item.name} onClick={() => store(saved.filter(other => other !== item))}>×</button>
        </div>)}
        {error && <span role="alert">{error}</span>}
      </div>
    </div>
  </div>;
}

export function readLabelOrder(key: string, labels: string[]) {
  let preferred: string[] = [];
  try {
    const value = JSON.parse(preferences.getItem(key) || "[]");
    if (Array.isArray(value)) preferred = value.filter(label => labels.includes(label));
  } catch { /* Use the configured class order when local storage is unavailable. */ }
  return [...new Set([...preferred, ...labels])];
}
