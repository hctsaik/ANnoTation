import { useEffect, useRef } from "react";
import { api } from "./api";
import type { CanvasView, WorkPosition } from "./types";

// The native host chooses a new localhost port on every launch. Store only
// presentation state with the local service, never folder grants or image data.
export function useWorkPosition(report: (message: string) => void) {
  const enabled = useRef(false);
  const latest = useRef<WorkPosition | null>(null);
  const pending = useRef<WorkPosition | null>(null);
  const writing = useRef(false);
  const timeout = useRef<number | undefined>(undefined);
  const views = useRef(new Map<string, { item: string; view: CanvasView }>());
  const errorShown = useRef(false);

  async function flush() {
    if (writing.current || !enabled.current) return;
    writing.current = true;
    try {
      while (pending.current) {
        const next = pending.current;
        pending.current = null;
        try {
          await api.rememberWork(next);
          errorShown.current = false;
        } catch {
          if (!errorShown.current) report("未能記住工作位置，標註儲存不受影響。");
          errorShown.current = true;
        }
      }
    } finally { writing.current = false; }
  }

  useEffect(() => {
    const persist = () => { void flush(); };
    window.addEventListener("pagehide", persist);
    return () => {
      window.removeEventListener("pagehide", persist);
      window.clearTimeout(timeout.current);
      persist();
    };
  }, []);

  function currentView(manifest: string, item: string) {
    const saved = views.current.get(manifest);
    return saved?.item === item ? saved.view : undefined;
  }

  function remember(position: WorkPosition, immediate = false) {
    const { manifest_id, item_id, zoom, x, y } = position;
    views.current.set(manifest_id, { item: item_id, view: { zoom, x, y } });
    if (JSON.stringify(position) === JSON.stringify(latest.current)) return;
    latest.current = pending.current = position;
    window.clearTimeout(timeout.current);
    if (immediate) void flush();
    else timeout.current = window.setTimeout(flush, 180);
  }
  return { enabled, latest, currentView, remember, flush };
}
