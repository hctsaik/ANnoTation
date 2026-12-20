import { useEffect, useState } from "react";
import App from "./App";
import { request, viewerCleanup } from "./api";
import { loadPreferences } from "./preferences";
import type { Annotation } from "./types";
import { prepareViewerResult, type ViewerTask } from "./viewerSession";

function reply(type: string, payload: object = {}) {
  window.parent.postMessage({ type: "NATIVEAPP_CV_" + type, ...payload }, "*");
}

function encodeImage(blob: Blob) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1]);
    reader.onerror = () => reject(new Error("無法讀取 Viewer 影像。"));
    reader.readAsDataURL(blob);
  });
}

// The shell loads this in a separate frame. Never change the ordinary tab's
// open project, resume position, or draft when a Viewer task arrives.
export function CvReviewEditor() {
  const [task, setTask] = useState<ViewerTask | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    let id = "";
    let manifest = "";
    let release: ((manifest: string) => void) | undefined;
    let disposed = false;
    const close = () => {
      disposed = true;
      if (!manifest) return;
      release?.(manifest);
      manifest = "";
    };
    async function receive(event: MessageEvent) {
      if (event.source !== window.parent || !["null", "file://"].includes(event.origin)) return;
      const d = event.data;
      if (d?.type === "NATIVEAPP_CV_RETURN_RESULT" && d.taskId === id && !d.ok) {
        setSaving(false);
        setError(d.error || "Viewer 未接收結果，請重新儲存。");
      }
      if (d?.type !== "NATIVEAPP_CV_TASK" || id || disposed || !(d.image instanceof Blob) ||
          !Array.isArray(d.annotation?.shapes) || !Array.isArray(d.labels) || !/^[a-f0-9]{32}$/.test(d.taskId)) return;
      id = d.taskId;
      try {
        const labels = [...new Set<string>([...d.labels, d.annotation.shapes[0]?.label].filter(Boolean))];
        if (!labels.length) labels.push("object");
        const [preview, cleanup] = await Promise.all([encodeImage(d.image), viewerCleanup(), loadPreferences()]);
        release = cleanup;
        if (disposed) return;
        const session = await request<{manifest: string; item: string}>("/api/projects/viewer-session", {
          method: "POST", body: JSON.stringify({ task: id, preview, labels, annotation: d.annotation }),
        });
        manifest = session.manifest;
        if (disposed) return close();
        setTask({ ...session, taskId: id, preview, annotation: d.annotation, labels });
        reply("TASK_READY", { taskId: id, ok: true });
      } catch (e) {
        if (!disposed) reply("TASK_READY", { taskId: id, ok: false,
          error: (e as { status?: number })?.status === 404
            ? "請先保存工作並重新啟動 NativeApp，以載入完整 Annotation 工作台。"
            : e instanceof Error ? e.message : "無法開啟 Annotation 工作台。" });
      }
    }
    window.addEventListener("message", receive);
    window.addEventListener("pagehide", close);
    reply("READY");
    return () => {
      window.removeEventListener("message", receive);
      window.removeEventListener("pagehide", close);
      close();
    };
  }, []);
  if (!task) return <main className="boot-screen">正在開啟 Annotation 工作台…</main>;
  function submit(draft: Annotation) {
    if (!task || saving) return;
    const annotation = prepareViewerResult(task.annotation, draft);
    if (!annotation.shapes.length && !window.confirm("要送回刪除這個物件的結果，供 Viewer 確認嗎？")) return;
    setSaving(true);
    setError("");
    reply("RETURN", { taskId: task.taskId, annotation });
  }
  return <App viewer={{ ...task, submit, saving, error }} />;
}
