import { request } from "./api";
import { isNativeAppHost } from "./host";
import type { AnalysisFilters } from "./datasetAnalysisModel";

type SavedAnalysisSliceDraft = Readonly<{
  name: string;
  filters: Readonly<AnalysisFilters>;
  itemIds: readonly string[];
  selectedId: string | null;
}>;

export type SavedAnalysisSlice = SavedAnalysisSliceDraft & Readonly<{
  id: string;
  createdAt: string;
}>;

function slicesPath(datasetId: string) {
  return `/api/manifests/${encodeURIComponent(datasetId)}/analysis-slices`;
}

export async function listSavedAnalysisSlices(
  datasetId: string,
  onWarning?: (message: string) => void,
): Promise<SavedAnalysisSlice[]> {
  const { slices, unreadableCount } = await request<{ slices: SavedAnalysisSlice[]; unreadableCount: number }>(slicesPath(datasetId));
  if (unreadableCount) onWarning?.(`有 ${unreadableCount.toLocaleString("zh-TW")} 個已儲存切片無法讀取。`);
  return slices;
}

export async function saveAnalysisSlice(datasetId: string, draft: SavedAnalysisSliceDraft): Promise<SavedAnalysisSlice> {
  const result = await request<{ slice: SavedAnalysisSlice }>(slicesPath(datasetId), {
    method: "POST",
    body: JSON.stringify(draft),
  });
  return result.slice;
}

export function deleteSavedAnalysisSlice(datasetId: string, sliceId: string): Promise<void> {
  const path = `${slicesPath(datasetId)}/${encodeURIComponent(sliceId)}`;
  if (isNativeAppHost()) return request<void>(`${path}/delete`, { method: "POST" });
  return request<void>(path, { method: "DELETE" });
}
