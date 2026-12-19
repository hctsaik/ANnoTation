import { nativeAppParent } from "./nativeAppParent";
import type { Annotation } from "./types";

export type SegmentationTask = {
  taskId: string;
  manifestId: string;
  itemId: string;
  originalName: string;
  transferName: string;
};

export type SegmentationResult = {
  taskId: string;
  label: string;
  annotation: Annotation;
};

export function openSegmentation(task: SegmentationTask, image: Blob, annotation: Annotation): Promise<void> {
  const host = nativeAppParent();
  if (!host) throw new Error("請從 NativeApp 開啟 Annotation。");
  return new Promise((resolve, reject) => {
    function complete(error?: string) {
      window.clearTimeout(timeout);
      window.removeEventListener("message", receive);
      if (error) reject(new Error(error));
      else resolve();
    }
    function receive(event: MessageEvent) {
      const reply = event.data;
      if (!host!.matches(event) || reply?.type !== "NATIVEAPP_SEGMENTATION_OPEN_RESULT" || reply.taskId !== task.taskId) return;
      complete(reply.ok === true ? undefined : reply.error || "無法開啟 Segmentation。");
    }
    // The NativeApp host can spend up to 120 s launching/receiving the task.
    // Wait slightly longer so a slow successful handoff keeps its ticket.
    const timeout = window.setTimeout(() => complete("Segmentation 尚未確認收到影像，請再試一次。"), 125000);
    window.addEventListener("message", receive);
    host.send({ type: "NATIVEAPP_SEGMENTATION_OPEN", taskId: task.taskId, name: task.transferName, image, annotation });
  });
}
