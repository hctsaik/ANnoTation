import { useId, useLayoutEffect, useRef, useState } from "react";
import { alignedThumbnail, ThumbnailAnnotationOverlay } from "./ThumbnailAnnotationOverlay";
import type { Annotation, Item } from "./types";

type Decision = NonNullable<Item["review_status"]>;

type Props = {
  item: Item;
  annotation?: Annotation;
  imageUrl: string;
  showOverlay: boolean;
  onShowOverlay: (value: boolean) => void;
  note: string;
  busy: boolean;
  loading: boolean;
  canReview: boolean;
  canLaunch: boolean;
  error: string;
  notice: string;
  onNoteChange: (note: string) => void;
  onReview: (status: Decision) => void;
  onRefresh: () => void;
  onLaunch: () => void;
  onOpenEditor: () => void;
  onClose: () => void;
};

const STATUS_LABELS: Record<Decision, string> = { pending: "待審查", approved: "已核准", rejected: "已退回" };

export function ReviewGalleryDetail({ item, annotation, imageUrl, showOverlay, onShowOverlay, note, busy, loading, canReview, canLaunch,
  error, notice, onNoteChange, onReview, onRefresh, onLaunch, onOpenEditor, onClose }: Props) {
  const titleId = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const [dimensions, setDimensions] = useState<{ width: number; height: number }>();
  const [imageFailed, setImageFailed] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);
  const path = item.relative_folder ? `${item.relative_folder}/${item.name}` : item.name;
  const status = item.review_status ?? "pending";
  const shapes = annotation?.shapes ?? item.shapes ?? [];
  const labels = [...new Set(shapes.length ? shapes.map((shape) => shape.label) : item.labels ?? [])].filter(Boolean);
  const width = annotation?.imageWidth ?? item.width;
  const height = annotation?.imageHeight ?? item.height;

  useLayoutEffect(() => {
    const modal = dialog.current;
    if (!modal) return;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const galleryHeading = modal.closest(".review-gallery")?.querySelector<HTMLElement>("h2");
    modal.showModal();
    closeButton.current?.focus({ preventScroll: true });
    return () => {
      if (modal.open) modal.close();
      const target = opener?.isConnected && !opener.matches(":disabled") ? opener : galleryHeading;
      if (target?.isConnected) target.focus({ preventScroll: true });
    };
  }, []);

  return <dialog className="review-gallery-detail" ref={dialog} aria-labelledby={titleId}
    onCancel={(event) => { event.preventDefault(); onClose(); }}>
    <header className="review-gallery-detail-header">
      <h2 id={titleId}>詳細檢視 · {item.name}</h2>
      <div className="review-gallery-settings">
        <label className="review-gallery-toggle"><input type="checkbox" checked={showOverlay}
          onChange={(event) => onShowOverlay(event.target.checked)} />顯示標注框</label>
        <button className="quiet-button" ref={closeButton} type="button" aria-label="關閉詳細檢視" aria-keyshortcuts="Escape" onClick={onClose}>關閉</button>
      </div>
    </header>
    {(error || notice) && <p className="review-gallery-detail-message" role={error ? "alert" : "status"}>{error || notice}</p>}
    <div className="review-gallery-detail-body">
      <div className="review-gallery-detail-image" aria-busy={loading}>
        {imageUrl && !imageFailed ? <>
          <img src={imageUrl} alt={path} onLoad={({ currentTarget }) => {
            setDimensions({ width: currentTarget.naturalWidth, height: currentTarget.naturalHeight });
          }} onError={() => setImageFailed(true)} />
          {showOverlay && alignedThumbnail(width, height, dimensions) && shapes.length > 0 &&
            <ThumbnailAnnotationOverlay className="review-gallery-overlay" width={width} height={height} shapes={shapes} />}
        </> : <p role="status">{loading ? "載入影像與標注中…" : "無法讀取原始影像"}</p>}
      </div>
      <div className="review-gallery-detail-sidebar">
        <dl className="review-gallery-detail-metadata">
          <div><dt>影像</dt><dd>{path}</dd></div>
          <div><dt>標注數量</dt><dd>{annotation?.shapes.length ?? item.shape_count ?? shapes.length}</dd></div>
          <div><dt>物件標籤</dt><dd>{labels.join("、") || "無"}</dd></div>
          <div><dt>圖片分類</dt><dd>{item.classification || "無"}</dd></div>
          <div><dt>審核狀態</dt><dd><span className={`review-gallery-status ${status}`}>{STATUS_LABELS[status]}</span></dd></div>
          {item.reviewer && <div><dt>審核者</dt><dd>{item.reviewer}{item.reviewed_at && ` · ${new Date(item.reviewed_at).toLocaleString("zh-TW")}`}</dd></div>}
          {item.review_negative && <div><dt>樣本</dt><dd>已確認負樣本</dd></div>}
        </dl>
        <label className="field-label">審核備註<textarea rows={3} maxLength={4000} value={note}
          onChange={(event) => onNoteChange(event.target.value)} disabled={!canReview} /></label>
        <div className="review-actions">
          <button className="reject-button" type="button" disabled={!canReview} onClick={() => onReview("rejected")}>退回修正</button>
          <button className="approve-button" type="button" disabled={!canReview} onClick={() => onReview("approved")}>核准標注</button>
        </div>
        {status !== "pending" && (confirmReset ? <div className="review-gallery-detail-reset" role="group" aria-label="確認重設審核">
          <p>清除這張影像的審核狀態與備註？</p>
          <button className="quiet-button" type="button" disabled={!canReview} onClick={() => { setConfirmReset(false); onReview("pending"); }}>確認重設</button>
          <button className="quiet-button" type="button" onClick={() => setConfirmReset(false)}>取消</button>
        </div> : <button className="text-action" type="button" disabled={!canReview} onClick={() => setConfirmReset(true)}>重設為待審</button>)}
      </div>
    </div>
    <footer className="review-gallery-detail-footer">
      <button className="quiet-button" type="button" disabled={!canLaunch} onClick={onLaunch}>在 X-AnyLabeling 開啟</button>
      <button className="quiet-button" type="button" disabled={busy} onClick={() => { setImageFailed(false); onRefresh(); }}>重新讀取標注</button>
      <button className="primary-button" type="button" disabled={busy || loading} onClick={onOpenEditor}>開啟完整編輯器</button>
    </footer>
  </dialog>;
}
