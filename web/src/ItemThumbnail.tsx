import { useEffect, useRef, useState } from "react";
import { loadThumbnailUrl } from "./api";

type Props = { manifestId: string; itemId: string; annotated?: boolean };

export function ItemThumbnail({ manifestId, itemId, annotated }: Props) {
  const tile = useRef<HTMLSpanElement>(null);
  const [imageUrl, setImageUrl] = useState("");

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

  return <span className="item-thumb" aria-hidden="true" ref={tile}>
    {imageUrl ? <img src={imageUrl} alt="" decoding="async" onError={() => setImageUrl("")} /> : <span className="thumb-placeholder">▧</span>}
    {annotated && <i />}
  </span>;
}
