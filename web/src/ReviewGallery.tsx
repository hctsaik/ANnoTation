import { preferences as studioPreferences } from "./preferences";
import { useState, type CSSProperties, type ReactNode } from "react";
import { ItemThumbnail } from "./ItemThumbnail";
import { alignedThumbnail, thumbnailLabelColor, ThumbnailAnnotationOverlay } from "./ThumbnailAnnotationOverlay";
import type { Item } from "./types";
import "./review-gallery.css";

type Decision = "approved" | "rejected";
type Props = {
  manifestId: string;
  items: readonly Item[];
  selectedId: string;
  busy?: boolean;
  readOnly?: boolean;
  thumbnailRevision?: number;
  onSelect: (itemId: string) => void;
  onReview: (itemId: string, status: Decision) => void;
  renderDetail?: (showOverlay: boolean, showOverlays: (value: boolean) => void) => ReactNode;
};

const COLUMNS = [2, 3, 4, 5, 6];
const PREFERENCES_KEY = "annotation-review-gallery";
const STATUS_LABELS = { pending: "待審查", approved: "已核准", rejected: "已退回" };

type GalleryPreferences = { columns: number; showOverlay: boolean };
const DEFAULT_PREFERENCES: GalleryPreferences = { columns: 3, showOverlay: true };

function readPreferences(): GalleryPreferences {
  try {
    const saved = JSON.parse(studioPreferences.getItem(PREFERENCES_KEY) ?? "null") as Partial<GalleryPreferences> | null;
    return {
      columns: typeof saved?.columns === "number" && COLUMNS.includes(saved.columns) ? saved.columns : DEFAULT_PREFERENCES.columns,
      showOverlay: typeof saved?.showOverlay === "boolean" ? saved.showOverlay : DEFAULT_PREFERENCES.showOverlay,
    };
  } catch {
    return DEFAULT_PREFERENCES;
  }
}

function GalleryImage({ manifestId, item, showOverlay }: { manifestId: string; item: Item; showOverlay: boolean }) {
  const [dimensions, setDimensions] = useState<{ width: number; height: number }>();
  const { width, height, shapes } = item;
  const aligned = alignedThumbnail(width, height, dimensions);

  return <span className="review-gallery-photo" aria-hidden="true"
    onLoadCapture={(event) => {
      const image = event.target;
      if (!(image instanceof HTMLImageElement)) return;
      const updateDimensions = () => {
        if (image.isConnected) setDimensions({ width: image.naturalWidth, height: image.naturalHeight });
      };
      if (typeof image.decode === "function") {
        void image.decode().then(updateDimensions, () => { if (image.isConnected) setDimensions(undefined); });
      } else updateDimensions();
    }} onErrorCapture={() => setDimensions(undefined)}>
    <ItemThumbnail manifestId={manifestId} itemId={item.item_id} />
    {showOverlay && aligned && shapes?.length ? <ThumbnailAnnotationOverlay className="review-gallery-overlay" width={width} height={height} shapes={shapes} /> : null}
  </span>;
}

export function ReviewGallery({ manifestId, items, selectedId, busy = false, readOnly = false, thumbnailRevision = 0, onSelect, onReview, renderDetail }: Props) {
  const [preferences, setPreferences] = useState(readPreferences);

  function updatePreferences(next: GalleryPreferences) {
    setPreferences(next);
    try {
      studioPreferences.setItem(PREFERENCES_KEY, JSON.stringify(next));
    } catch {
      // Preferences remain available for this session when browser storage is unavailable.
    }
  }

  function changeOverlay(showOverlay: boolean) {
    updatePreferences({ ...preferences, showOverlay });
  }

  return <section className="review-gallery" aria-labelledby="review-gallery-title">
    <header className="review-gallery-header">
      <h2 id="review-gallery-title" tabIndex={-1}>審核圖庫</h2>
      <div className="review-gallery-settings" role="group" aria-label="圖庫顯示設定">
        <label className="review-gallery-columns" title="窄畫面會依寬度減少每行顯示數量">每行圖片數
          <select value={preferences.columns} onChange={(event) => updatePreferences({ ...preferences, columns: Number(event.target.value) })}>
            {COLUMNS.map((columns) => <option key={columns} value={columns}>{columns}</option>)}
          </select>
        </label>
        <label className="review-gallery-toggle"><input type="checkbox" checked={preferences.showOverlay}
          onChange={(event) => changeOverlay(event.target.checked)} />顯示標注框</label>
      </div>
    </header>

    {items.length ? <ul className="review-gallery-grid" role="list" aria-label="目前頁面影像" style={{ "--review-gallery-columns": preferences.columns } as CSSProperties}>
      {items.map((item) => {
        const path = item.relative_folder ? `${item.relative_folder}/${item.name}` : item.name;
        const status = item.review_status ?? "pending";
        const shapeCount = item.shape_count ?? item.shapes?.length ?? 0;
        const classes = [...new Set(item.labels ?? item.shapes?.map((shape) => shape.label))].filter((label) => typeof label === "string" && label.trim());
        const selected = item.item_id === selectedId;
        return <li key={item.item_id} className={`review-gallery-card${selected ? " is-selected" : ""}`}>
          <button className="review-gallery-open" type="button" disabled={busy} aria-current={selected ? "true" : undefined}
            aria-haspopup="dialog" aria-label={`詳細檢視 ${path}`} title={path} onClick={(event) => {
              event.currentTarget.focus({ preventScroll: true });
              onSelect(item.item_id);
            }}>
            <GalleryImage key={`${manifestId}:${item.item_id}:${thumbnailRevision}`} manifestId={manifestId} item={item} showOverlay={preferences.showOverlay} />
            <span className="review-gallery-name">
              <strong>{item.name}</strong>
              {item.relative_folder && <small>{item.relative_folder}</small>}
            </span>
          </button>
          <div className="review-gallery-meta">
            <span>{item.review_negative ? "已確認負樣本" : shapeCount > 0 ? `${shapeCount.toLocaleString()} 個物件` : "沒有物件標注"}</span>
            <span className={`review-gallery-status ${status}`}>{STATUS_LABELS[status]}</span>
          </div>
          {(classes.length > 0 || item.classification) && <div className="review-gallery-classes">
            {classes.length > 0 && <span className="review-gallery-labels" title={classes.join("、")} role="group" aria-label={`物件標籤 ${classes.join("、")}`}>
              {classes.slice(0, 3).map((label) => <span key={label} className="review-gallery-label">
                <i aria-hidden="true" style={{ backgroundColor: thumbnailLabelColor(label) }} />{label}
              </span>)}
              {classes.length > 3 && <span aria-hidden="true">+{classes.length - 3}</span>}
            </span>}
            {item.classification && <span className="review-gallery-classification" title={`影像分類：${item.classification}`}>分類 · {item.classification}</span>}
          </div>}
          <div className="review-gallery-actions" role="group" aria-label={`審核 ${path}`}>
            <button className="review-gallery-approve" type="button" aria-label={`核准 ${path}`} disabled={busy || readOnly || status === "approved"} onClick={() => onReview(item.item_id, "approved")}>核准</button>
            <button className="review-gallery-reject" type="button" aria-label={`退回 ${path}`} disabled={busy || readOnly || status === "rejected"} onClick={() => onReview(item.item_id, "rejected")}>退回</button>
          </div>
        </li>;
      })}
    </ul> : <p className="review-gallery-empty">沒有符合篩選條件的影像。</p>}
    {renderDetail?.(preferences.showOverlay, changeOverlay)}
  </section>;
}
