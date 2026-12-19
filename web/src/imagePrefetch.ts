import { loadVersionedImageUrl } from "./api";
import type { Item } from "./types";

const MAX_BYTES = 64 * 1024 * 1024;

type Entry = {
  controller: AbortController;
  width: number;
  height: number;
  url?: string;
  image?: HTMLImageElement;
  revision?: string;
  pending?: Promise<void>;
};

/** Owns only the two neighbours. The editor owns the current URL, including after take(). */
export class ImagePrefetch {
  private manifest = "";
  private entries = new Map<string, Entry>();

  async update(manifest: string, queue: readonly Item[], selectedId: string) {
    if (this.manifest !== manifest) this.clear();
    this.manifest = manifest;
    const position = queue.findIndex((item) => item.item_id === selectedId);
    if (!manifest || !selectedId || position < 0) {
      this.clear();
      return;
    }

    // Reserve decoded RGBA bytes before starting either request. Prefer forward
    // progress when both neighbours would exceed the budget together.
    let remaining = MAX_BYTES;
    const wanted = new Map<string, { width: number; height: number }>();
    for (const item of [queue[position + 1], queue[position - 1]]) {
      if (!item || item.item_id === selectedId || wanted.has(item.item_id)) continue;
      const { width, height } = item;
      if (!width || !height || width < 1 || height < 1 || !Number.isSafeInteger(width) || !Number.isSafeInteger(height)) continue;
      const bytes = width * height * 4;
      if (bytes > remaining) continue;
      remaining -= bytes;
      wanted.set(item.item_id, { width, height });
    }

    for (const [id, entry] of this.entries) {
      const size = wanted.get(id);
      if (!size || size.width !== entry.width || size.height !== entry.height) this.discard(id);
    }
    for (const [id, size] of wanted) {
      if (this.entries.has(id)) continue;
      const entry: Entry = { ...size, controller: new AbortController() };
      this.entries.set(id, entry);
      entry.pending = this.load(manifest, id, entry);
    }
    await Promise.all(Array.from(this.entries.values(), (entry) => entry.pending));
  }

  private async load(manifest: string, id: string, entry: Entry) {
    const { signal } = entry.controller;
    try {
      const { url, imageRevision } = await loadVersionedImageUrl(manifest, id, signal);
      if (signal.aborted) {
        URL.revokeObjectURL(url);
        return;
      }
      entry.url = url;
      if (!imageRevision || !/^[0-9a-f]{64}$/.test(imageRevision)) {
        this.discard(id);
        return;
      }
      const image = new Image();
      entry.image = image;
      image.src = url;
      await image.decode();
      if (signal.aborted) return;
      if (image.naturalWidth !== entry.width || image.naturalHeight !== entry.height) {
        this.discard(id);
        return;
      }
      entry.revision = imageRevision;
    } catch {
      // A failed prefetch is a miss. A later request may already own this ID.
      if (this.entries.get(id) === entry) this.discard(id);
    }
  }

  /** Cancel neighbours from the old queue, preserving only a possible hit. */
  retainSelection(manifest: string, id: string) {
    for (const key of this.entries.keys()) {
      if (key !== id || !this.hasReady(manifest, key)) this.discard(key);
    }
  }

  hasReady(manifest: string, id: string) {
    return this.manifest === manifest && Boolean(this.entries.get(id)?.revision);
  }

  /** Only a fresh item detail can authorize a hit. Never serve a pending or stale image. */
  take(manifest: string, id: string, imageRevision: string): string | undefined {
    if (this.manifest !== manifest) return;
    const entry = this.entries.get(id);
    if (!entry?.revision || entry.revision !== imageRevision) {
      this.discard(id);
      return;
    }
    this.entries.delete(id);
    return entry.url;
  }

  private discard(id: string) {
    const entry = this.entries.get(id);
    if (!entry) return;
    this.entries.delete(id);
    entry.controller.abort();
    if (entry.image) entry.image.removeAttribute("src");
    if (entry.url) URL.revokeObjectURL(entry.url);
  }

  clear() {
    for (const id of this.entries.keys()) this.discard(id);
    this.manifest = "";
  }
}
