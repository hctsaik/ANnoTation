export type WorkspaceOperation = "reading" | "writing" | "handoff" | "processing" | null;

type CloseState = {
  operation: WorkspaceOperation;
  segmentationActive: boolean;
  gestureActive: boolean;
  saving: boolean;
  dirty: boolean;
  reviewPending: boolean;
  videoDirty: boolean;
  loading: boolean;
};

// A pending read must never mask work that still needs the user's attention.
export function closeReason(state: CloseState): string | null {
  if (state.operation === "handoff") return "正在與 Segmentation 交接，請等候傳送完成。";
  if (state.segmentationActive) return "請先在 Segmentation 完成或取消編修，再關閉工作台。";
  if (state.gestureActive) return "請先完成畫布編輯，或按 Esc 取消本次操作。";
  if (state.saving || state.operation === "writing") return "正在寫入，請等候儲存完成再關閉。";
  if (state.operation === "processing") return "正在處理工作，請等候操作完成再關閉。";
  if (state.dirty) return "標注尚未儲存，請先保存標注再關閉。";
  if (state.reviewPending) return "審核備註尚未提交，請先提交或放棄備註草稿。";
  if (state.videoDirty) return "影片標注尚未儲存，請先保存影格再關閉。";
  if (state.loading || state.operation === "reading") return "載入中，請稍後再關閉";
  return null;
}
