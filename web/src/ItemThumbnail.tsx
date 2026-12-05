import { useEffect, useRef, useState } from "react";
import { loadThumbnailUrl } from "./api";
import { alignedThumbnail, ThumbnailAnnotationOverlay } from "./ThumbnailAnnotationOverlay";
import type { Item } from "./types";

type Props = {
  manifestId: string;
  itemId: string;
  annotated?: boolean;
  comparison?: Pick<Item, "width" | "height" | "shapes">;
};

export function ItemThumbnail({ manifestId, itemId, annotated, comparison }: Props) {
  const tile = useRef<HTMLSpanElement>(null);
  const [imageUrl, setImageUrl] = useState("");
  const [previewDimensions, setPreviewDimensions] = useState<{ url: string; width: number; height: number }>();

  useEffect(() => {
    const node = tile.current;
    if (!node) return;
    const request = new AbortController();
    let objectUrl = "";

    async function load() {
      try {
        const url = await loadThumbnailUrl(manifestId, itemId, request.signal);
        if (request.signal.aborted) {
          URL.revokeObjectURL(url);
        } else {
          objectUrl = url;
          setImageUrl(url);
        }
      } catch {
        // A missing or unsupported source keeps the placeholder and row controls usable.
      }
    }

    let observer: IntersectionObserver | undefined;
    if (typeof IntersectionObserver !== "undefined") {
      observer = new IntersectionObserver((entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          observer?.disconnect();
          void load();
        }
      });
      observer.observe(node);
    } else {
      void load();
    }

    return () => {
      request.abort();
      observer?.disconnect();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [manifestId, itemId]);

  const { width, height, shapes } = comparison ?? {};
  const rendered = previewDimensions?.url === imageUrl ? previewDimensions : undefined;
  const unaligned = rendered && !alignedThumbnail(width, height, rendered);
  return <>
    <span className="item-thumb" aria-hidden="true" ref={tile} title={comparison ? "原圖縮圖" : undefined}>
      {imageUrl ? <img src={imageUrl} alt="" decoding="async" onError={() => setImageUrl("")} /> : <span className="thumb-placeholder">▧</span>}
      {annotated && <i />}
    </span>
    {comparison && <span className="item-thumb item-thumb-preview" aria-hidden="true" title={unaligned ? "標注縮圖無法與原圖對齊" : "標注縮圖"}>
      {imageUrl && shapes?.length ? <>
        <img src={imageUrl} alt="" decoding="async" className={unaligned ? "item-thumb-unaligned" : undefined} onLoad={(event) => {
          setPreviewDimensions({ url: imageUrl, width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight });
        }} />
        {unaligned ? <span className="item-thumb-preview-empty">—</span> : rendered &&
          <ThumbnailAnnotationOverlay className="item-thumb-annotation-overlay" width={width} height={height} shapes={shapes} />}
      </> : <span className="item-thumb-preview-empty">{shapes?.length ? "—" : "無框"}</span>}
    </span>}
  </>;
}
