import { afterEach, describe, expect, it, vi } from "vitest";
import { request } from "./api";
import { EMPTY_ANALYSIS_FILTERS } from "./datasetAnalysisModel";
import { isNativeAppHost } from "./host";
import {
  deleteSavedAnalysisSlice, listSavedAnalysisSlices, saveAnalysisSlice, type SavedAnalysisSlice,
} from "./savedAnalysisSlices";

vi.mock("./api", () => ({ request: vi.fn() }));
vi.mock("./host", () => ({ isNativeAppHost: vi.fn() }));

const requestMock = vi.mocked(request);
const isNativeAppHostMock = vi.mocked(isNativeAppHost);
const path = "/api/manifests/dataset%2F1/analysis-slices";
const draft = {
  name: "夜班待審",
  filters: { ...EMPTY_ANALYSIS_FILTERS, query: "line A", triage: "pending-low" },
  itemIds: ["image-2", "image-1"],
  selectedId: "image-1",
} as const;
const saved: SavedAnalysisSlice = { ...draft, id: "slice/1", createdAt: "2026-11-29T12:00:00+00:00" };

afterEach(() => {
  requestMock.mockReset();
  isNativeAppHostMock.mockReset();
});

describe("saved analysis slices client", () => {
  it("returns valid slices along with a corruption warning", async () => {
    requestMock.mockResolvedValue({ slices: [saved], unreadableCount: 2 });
    const warning = vi.fn();
    await expect(listSavedAnalysisSlices("dataset/1", warning)).resolves.toEqual([saved]);
    expect(requestMock).toHaveBeenCalledWith(path);
    expect(warning).toHaveBeenCalledWith("有 2 個已儲存切片無法讀取。");
  });

  it("sends the exact filters, ordered membership, and selection to the dataset route", async () => {
    requestMock.mockResolvedValue({ slice: saved });
    await expect(saveAnalysisSlice("dataset/1", draft)).resolves.toEqual(saved);
    expect(requestMock).toHaveBeenCalledWith(path, { method: "POST", body: JSON.stringify(draft) });
  });

  it("lets callers present storage errors and scopes deletion by dataset and slice", async () => {
    isNativeAppHostMock.mockReturnValue(false);
    requestMock.mockRejectedValueOnce(new Error("磁碟空間不足"));
    await expect(saveAnalysisSlice("dataset/1", draft)).rejects.toThrow("磁碟空間不足");
    requestMock.mockResolvedValueOnce(undefined);
    await deleteSavedAnalysisSlice("dataset/1", saved.id);
    expect(requestMock).toHaveBeenLastCalledWith(`${path}/slice%2F1`, { method: "DELETE" });
  });

  it("uses the authenticated POST action in NativeApp", async () => {
    isNativeAppHostMock.mockReturnValue(true);
    requestMock.mockResolvedValueOnce(undefined);
    await deleteSavedAnalysisSlice("dataset/1", saved.id);
    expect(requestMock).toHaveBeenCalledWith(`${path}/slice%2F1/delete`, { method: "POST" });
  });
});
