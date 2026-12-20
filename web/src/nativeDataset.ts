import { useEffect, useRef } from "react";

export type SourceGrant = { grant_id: string; display_name: string };
export type Position = {
  name?: string; item?: string; index?: number; total?: number; done?: number;
  tool?: string; view?: Record<string, number>; manifest?: string; label?: string;
  project?: string; frame?: number; mode?: string; page?: string; selection?: string[];
};
export type DatasetOpen = { grant: SourceGrant; position: Position; automatic: boolean };

// The opaque grant is validated by the worker. Never infer a path from display_name.
export function useDatasetCenter(enabled: boolean, open: (value: DatasetOpen) => void, resume = true) {
  const handler = useRef(open);
  handler.current = open;
  useEffect(() => {
    if (!enabled || window.parent === window) return;
    const receive = (e: MessageEvent) => {
      if (e.source !== window.parent || !["null","file://"].includes(e.origin)) return;
      if (e.data?.type === "NATIVEAPP_DATASET_OPEN" && typeof e.data.grant?.grant_id === "string"
          && e.data.position && typeof e.data.position === "object") handler.current(e.data);
    };
    window.addEventListener("message", receive);
    const timer = setTimeout(() => window.parent.postMessage({type:"NATIVEAPP_DATASET_READY",resume}, "*"),0);
    return () => { clearTimeout(timer); window.removeEventListener("message", receive); };
  }, [enabled, resume]);
}

export function useDatasetPosition(grant: string | undefined | null, position: Position | null) {
  const serialized = position ? JSON.stringify(position) : "";
  useEffect(() => {
    if (!grant || !serialized || window.parent === window || window.location.ancestorOrigins?.[0] !== "file://") return;
    const publish = () => window.parent.postMessage({type:"NATIVEAPP_DATASET_POSITION",grant_id:grant,
      position:JSON.parse(serialized)}, "*");
    const timer = setTimeout(publish,300);
    window.addEventListener("pagehide",publish);
    return () => { clearTimeout(timer); window.removeEventListener("pagehide",publish); };
  }, [grant,serialized]);
}
