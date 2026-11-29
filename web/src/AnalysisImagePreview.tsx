import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { AnnotationCanvas } from "./AnnotationCanvas";
import { api, loadImageUrl } from "./api";
import { minimumAnnotationConfidence, type AnalysisSample } from "./datasetAnalysisModel";
import type { Annotation, Item } from "./types";
import "./analysis-image-preview.css";

type Props = {
  manifestId: string;
  items: readonly AnalysisSample[];
  selectedId: string;
  onSelect: (itemId: string) => void;
  onClose: () => void;
  onInspect: (itemId: string) => void;
  onReview: (itemId: string) => void;
};

type Preview = {
  imageUrl: string;
  item: Item;
  annotation: Annotation;
  imageUnavailable: boolean;
  detailUnavailable: boolean;
};

const REVIEW_LABELS = { pending: "待審核", approved: "已核准", rejected: "已退回" };
const confidenceFormat = new Intl.NumberFormat("zh-TW", { style: "percent", maximumFractionDigits: 2 });

function formatConfidence(score?: number | null) {
  return typeof score === "number" && score >= 0 && score <= 1 ? confidenceFormat.format(score) : "未計分";
}

function PreviewContent({ manifestId, sample, showStoredShapes }: {
  manifestId: string;
  sample: AnalysisSample;
  showStoredShapes: boolean;
}) {
  const { item } = sample;
  const itemId = item.item_id;
  const [preview, setPreview] = useState<Preview | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let active = true;
    let imageUrl = "";
    const image = loadImageUrl(manifestId, itemId).then(async (url) => {
      if (!active) {
        URL.revokeObjectURL(url);
        return;
      }
      imageUrl = url;
      const decoded = new Image();
      decoded.src = url;
      await decoded.decode?.();
    });
    void Promise.allSettled([image, api.detail(manifestId, itemId)]).then(([imageResult, detailResult]) => {
      if (!active) return;
      const detail = detailResult.status === "fulfilled" ? detailResult.value : undefined;
      setPreview({
        imageUrl,
        item: detail?.item ?? item,
        annotation: detail?.annotation ?? { shapes: item.shapes ?? [], imageWidth: item.width ?? undefined, imageHeight: item.height ?? undefined },
        imageUnavailable: imageResult.status === "rejected",
        detailUnavailable: detailResult.status === "rejected",
      });
    });
    return () => {
      active = false;
      if (imageUrl) URL.revokeObjectURL(imageUrl);
    };
  }, [manifestId, item, itemId, attempt]);

  function retry() {
    setPreview(null);
    setAttempt((current) => current + 1);
  }

  const shapes = preview?.annotation.shapes ?? sample.item.shapes ?? [];
  const reviewStatus = preview?.item.review_status ?? sample.reviewStatus;
  const negative = preview?.item.review_negative ?? sample.item.review_negative;
  const width = preview?.annotation.imageWidth ?? item.width;
  const height = preview?.annotation.imageHeight ?? item.height;
  const classification = preview?.item.classification ?? item.classification;
  const reviewNote = preview?.item.review_comment ?? item.review_comment;

  return <div className="analysis-preview-body">
    <div className="analysis-preview-stage" aria-busy={!preview}>
      {!preview ? <div className="analysis-preview-placeholder" role="status">載入影像與標注中…</div>
        : preview.imageUnavailable ? <div className="analysis-preview-placeholder" role="status">
          <span>無法讀取原始影像</span>
          <button className="quiet-button" type="button" onClick={retry}>重試載入</button>
        </div>
        : <AnnotationCanvas itemKey={itemId} imageUrl={preview.imageUrl} annotation={preview.annotation} labels={sample.labels}
            readOnly readOnlyMessage="已儲存的標注，可在標注工作台編輯。" showStoredShapes={showStoredShapes} onChange={() => {}} />}
    </div>
    <section className="analysis-preview-detail" aria-label="樣本詳情">
      <h3>標注明細</h3>
      {preview?.detailUnavailable && <p className="analysis-preview-notice" role="status">
        目前顯示資料集的標注快照。<button className="text-action" type="button" onClick={retry}>重新讀取明細</button>
      </p>}
      <dl>
        {width && height ? <div><dt>尺寸</dt><dd>{width} × {height} px</dd></div> : null}
        <div><dt>審核</dt><dd>{REVIEW_LABELS[reviewStatus]}</dd></div>
        {negative && <div><dt>樣本</dt><dd>已確認負樣本</dd></div>}
        {classification && <div><dt>影像分類</dt><dd>{classification}</dd></div>}
        <div><dt>最低信心</dt><dd>{formatConfidence(minimumAnnotationConfidence(shapes))}</dd></div>
      </dl>
      {reviewNote && <p className="analysis-preview-note"><strong>審核備註</strong>{reviewNote}</p>}
      {shapes.length > 0
        ? <ul className="analysis-preview-shapes" aria-label="物件及信心度">
          {shapes.map((shape, index) => <li key={index}><span>{shape.label}</span><span>{formatConfidence(shape.score)}</span></li>)}
        </ul>
        : preview && <p className="analysis-preview-empty">此影像沒有物件標注。</p>}
    </section>
  </div>;
}

export function AnalysisImagePreview({ manifestId, items, selectedId, onSelect, onClose, onInspect, onReview }: Props) {
  const titleId = useId();
  const modal = useRef<HTMLDialogElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const previousButton = useRef<HTMLButtonElement>(null);
  const nextButton = useRef<HTMLButtonElement>(null);
  const [showStoredShapes, setShowStoredShapes] = useState(true);
  const index = items.findIndex(({ item }) => item.item_id === selectedId);
  const sample = items[index];
  const previous = items[index - 1];
  const next = index < 0 ? undefined : items[index + 1];

  useLayoutEffect(() => {
    const dialog = modal.current;
    if (!dialog) return;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const returnTarget = opener?.closest<HTMLElement>("[tabindex='0']");
    dialog.showModal();
    closeButton.current?.focus({ preventScroll: true });
    return () => {
      if (dialog.open) dialog.close();
      const target = opener?.isConnected ? opener : returnTarget;
      if (target?.isConnected) target.focus({ preventScroll: true });
    };
  }, []);

  function navigate(direction: AnalysisSample | undefined) {
    if (direction) onSelect(direction.item.item_id);
  }

  function handleKey(event: KeyboardEvent<HTMLDialogElement>) {
    if (event.defaultPrevented || event.nativeEvent.isComposing) return;
    if (event.key === "Escape") {
      event.preventDefault();
      onClose();
    } else if (!event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey
      && (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
      event.preventDefault();
      const backwards = event.key === "ArrowLeft";
      const target = backwards ? previous : next;
      if (target && event.target instanceof HTMLElement && event.target.closest(".analysis-preview-body")) {
        (backwards ? previousButton : nextButton).current?.focus({ preventScroll: true });
      }
      navigate(target);
    }
  }

  return <dialog className="analysis-preview" ref={modal} aria-labelledby={titleId} onKeyDown={handleKey}
    onCancel={(event) => { event.preventDefault(); onClose(); }}>
    <header className="analysis-preview-header">
      <div>
        <h2 id={titleId} title={sample?.relativePath}>{sample?.item.name ?? "影像預覽"}</h2>
        {sample?.item.relative_folder && <p title={sample.item.relative_folder}>{sample.item.relative_folder}</p>}
      </div>
      <div className="analysis-preview-header-actions">
        {sample && <label className="analysis-preview-overlay">
          <input type="checkbox" checked={showStoredShapes} onChange={(event) => setShowStoredShapes(event.target.checked)} />
          顯示標注
        </label>}
        <button className="quiet-button" type="button" ref={closeButton} aria-label="關閉預覽" aria-keyshortcuts="Escape" onClick={onClose}>
          <span aria-hidden="true">×</span>
        </button>
      </div>
    </header>
    {sample
      ? <PreviewContent key={`${manifestId}:${selectedId}`} manifestId={manifestId} sample={sample} showStoredShapes={showStoredShapes} />
      : <p className="analysis-preview-empty analysis-preview-missing" role="status">目前篩選已不包含這張影像。</p>}
    <footer className="analysis-preview-footer">
      <div className="analysis-preview-navigation" aria-label="樣本導覽">
        <button className="quiet-button" type="button" ref={previousButton} aria-label="上一張影像" aria-keyshortcuts="ArrowLeft"
          aria-disabled={!previous} title="上一張影像 · ←" onClick={() => navigate(previous)}>← 上一張</button>
        <span aria-live="polite" aria-atomic="true"><span className="visually-hidden">{sample?.item.name} </span>{index + 1} / {items.length}</span>
        <button className="quiet-button" type="button" ref={nextButton} aria-label="下一張影像" aria-keyshortcuts="ArrowRight"
          aria-disabled={!next} title="下一張影像 · →" onClick={() => navigate(next)}>下一張 →</button>
      </div>
      {sample && <div className="analysis-preview-actions">
        <button className="quiet-button" type="button" onClick={() => onReview(selectedId)}>前往審核這張影像</button>
        <button className="primary-button" type="button" onClick={() => onInspect(selectedId)}>開啟標注工作台</button>
      </div>}
    </footer>
  </dialog>;
}
