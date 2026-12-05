import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { UnifiedAssetQueue } from "./UnifiedAssetQueue";

const { request } = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("./api", () => ({ request, api: { directoryPickerAvailable: async () => false } }));

it("loads a selected folder and opens the next available asset after filtering", async () => {
  const onOpenImage = vi.fn();
  const onOpenVideo = vi.fn();
  const onChooseFolder = vi.fn().mockResolvedValue("/source/mixed");
  request.mockResolvedValueOnce({ assets: [] }).mockResolvedValueOnce({ added: 2, assets: [
    { id: "images", name: "Panel batch", kind: "image", status: "in_progress", annotated_count: 1, total_count: 2, manifest_id: "m", item_id: "next",
      summary: { label_counts: { scratch: 2 }, mean_confidence: 0.75, scored_shapes: 1 } },
    { id: "video", name: "Inspection.mov", kind: "video", status: "pending", annotated_count: 0, total_count: 5, video_id: "v" },
  ] });
  const user = userEvent.setup();
  render(<UnifiedAssetQueue {...{ onOpenImage, onOpenVideo, onChooseFolder }} />);
  await user.click(await screen.findByRole("button", { name: "選擇資產資料夾…" }));
  expect(screen.getByLabelText("資料夾路徑")).toHaveValue("/source/mixed");
  await user.click(screen.getByRole("button", { name: "掃描資料夾" }));
  expect(await screen.findByText("已掃描資料夾，新增 2 筆資產。")).toBeInTheDocument();
  expect(request).toHaveBeenLastCalledWith("/api/asset-queue", { method: "POST", body: JSON.stringify({ folder_path: "/source/mixed" }) });
  await user.click(screen.getByText("標注摘要"));
  expect(screen.getByText("scratch × 2")).toBeVisible();
  expect(screen.getByText("平均信心度 75.0% · 1 個有分數的物件")).toBeVisible();

  const next = screen.getByRole("button", { name: "開啟下一筆待標注" });
  await user.click(next);
  expect(onOpenImage).toHaveBeenCalledWith("m", "next");
  await user.selectOptions(screen.getByLabelText("資產類型"), "video");
  expect(within(screen.getByRole("table")).queryByText("Panel batch")).toBeNull();
  await user.type(screen.getByLabelText("搜尋資產名稱"), "inspection");
  await user.click(next);
  expect(onOpenVideo).toHaveBeenCalledWith("v");
  await user.selectOptions(screen.getByLabelText("資產狀態"), "annotated");
  expect(next).toBeDisabled();
  expect(screen.getByText("沒有符合篩選條件的資產。")).toBeInTheDocument();
});

it("archives only checked, ready assets and displays the resulting local path", async () => {
  const ready = { id: "ready", name: "Ready set", kind: "image", status: "annotated", annotated_count: 1,
    total_count: 1, manifest_id: "m", item_id: "first" };
  const pending = { id: "pending", name: "Waiting", kind: "image", status: "pending", annotated_count: 0,
    total_count: 1, manifest_id: "other", item_id: "next" };
  request.mockResolvedValueOnce({ assets: [ready, pending] }).mockResolvedValueOnce({ archived: 1, assets: [
    { ...ready, status: "archived", archive_path: "/app-data/archives/ready/1" }, pending,
  ] });
  const user = userEvent.setup();
  render(<UnifiedAssetQueue onOpenImage={vi.fn()} onOpenVideo={vi.fn()} />);
  const archive = screen.getByRole("button", { name: "歸檔已選資產" });
  expect(archive).toBeDisabled();
  await user.click(await screen.findByRole("checkbox", { name: "選取 Ready set 以歸檔" }));
  await user.click(archive);
  expect(request).toHaveBeenLastCalledWith("/api/asset-queue/archive", { method: "POST", body: JSON.stringify({ asset_ids: ["ready"] }) });
  expect(await screen.findByText("已將 1 筆資產歸檔到本機。")).toBeInTheDocument();
  await user.click(screen.getByText("本機歸檔位置"));
  expect(screen.getByText("/app-data/archives/ready/1")).toBeVisible();
});

it("opens image folders and video corrections directly in X-AnyLabeling", async () => {
  const assets = [
    { id: "image", name: "Checkpoint", kind: "image", status: "in_progress", annotated_count: 1,
      total_count: 2, manifest_id: "still", item_id: "next" },
    { id: "video", name: "legacy.avi", kind: "video", status: "annotated", annotated_count: 1,
      total_count: 8, video_id: "clip", clip_available: true, correction_frames: [4],
      legacy_status: "已同步", legacy_synced_at: "2026-11-03 10:22:00" },
  ];
  request.mockImplementation(async (path: string, options?: RequestInit) => {
    if (path === "/api/asset-queue") return { assets };
    if (path.endsWith("/external-tool-session")) return options?.method === "POST" ? { active: true } : { has_session: false };
    if (path.endsWith("/thumbnail")) return { jpeg: "test-thumbnail" };
    return { opened: true };
  });
  const onOpenImage = vi.fn();
  const onOpenVideo = vi.fn();
  const user = userEvent.setup();
  render(<UnifiedAssetQueue {...{ onOpenImage, onOpenVideo }} />);
  await user.click(await screen.findByRole("button", { name: "在 X-AnyLabeling 開啟 Checkpoint 的資料夾" }));
  expect(request).toHaveBeenCalledWith("/api/manifests/still/external-tool-session", { method: "POST", body: JSON.stringify({ action: "start" }) });
  expect(await screen.findByText("已要求 X-AnyLabeling 開啟 Checkpoint。")).toBeVisible();
  await user.click(screen.getByRole("button", { name: "在 X-AnyLabeling 開啟 legacy.avi 的整段結果" }));
  expect(request).toHaveBeenCalledWith("/api/videos/clip/x-anylabeling", { method: "POST", body: JSON.stringify({ action: "open" }) });
  expect(await screen.findByText("已要求 X-AnyLabeling 開啟 legacy.avi。")).toBeVisible();
  await user.click(screen.getByRole("button", { name: "legacy.avi 校正影格" }));
  const correction = await screen.findByRole("button", { name: "在 X-AnyLabeling 校正 legacy.avi 第 5 格" });
  await waitFor(() => expect(correction.querySelector("img")).toHaveAttribute("src", "data:image/jpeg;base64,test-thumbnail"));
  await user.click(correction);
  expect(request).toHaveBeenCalledWith("/api/videos/clip/frames/4/x-anylabeling", { method: "POST", body: JSON.stringify({ action: "open" }) });
  expect(onOpenVideo).not.toHaveBeenCalled();
  expect(onOpenImage).not.toHaveBeenCalled();
  expect(screen.getByText("舊版狀態 已同步")).toBeVisible();
});

it("opens a pending video straight into the native starting clip", async () => {
  const asset = { id: "video", name: "Inspection.avi", kind: "video", status: "pending", annotated_count: 0, total_count: 93, video_id: "v" };
  request.mockResolvedValueOnce({ assets: [asset] }).mockResolvedValueOnce({ opened: true })
    .mockResolvedValueOnce({ assets: [{ ...asset, status: "labeling", clip_available: true }] });
  const onOpenVideo = vi.fn();
  const user = userEvent.setup();
  render(<UnifiedAssetQueue onOpenImage={vi.fn()} onOpenVideo={onOpenVideo} />);
  const start = await screen.findByRole("button", { name: "在 X-AnyLabeling 開啟 Inspection.avi 的起始片段" });
  await user.click(start);
  expect(request).toHaveBeenCalledWith("/api/videos/v/x-anylabeling", { method: "POST", body: JSON.stringify({ action: "start" }) });
  expect(await within(screen.getByRole("table")).findByText("標注中")).toBeVisible();
  expect(onOpenVideo).not.toHaveBeenCalled();
});

it("confirms archive of every ready asset, including those hidden by the current filter", async () => {
  const assets = [
    { id: "still", name: "Still batch", kind: "image", status: "annotated", annotated_count: 1, total_count: 1 },
    { id: "movie", name: "Tracked video", kind: "video", status: "annotated", annotated_count: 4, total_count: 60 },
    { id: "partial", name: "Partial batch", kind: "image", status: "in_progress", annotated_count: 1, total_count: 3,
      archive_ready: true, manifest_id: "partial-manifest", item_id: "next-unlabeled" },
    { id: "waiting", name: "Pending asset", kind: "video", status: "pending", annotated_count: 0, total_count: 16 },
  ];
  request.mockResolvedValueOnce({ assets }).mockResolvedValueOnce({ archived: 3, assets: [
    ...assets.slice(0, 2).map((asset) => ({ ...asset, status: "archived" })),
    { ...assets[2], archive_ready: false, archive_path: "/app-data/archives/partial/1" }, assets[3],
  ] });
  const user = userEvent.setup();
  const onOpenImage = vi.fn();
  render(<UnifiedAssetQueue onOpenImage={onOpenImage} onOpenVideo={vi.fn()} />);
  const archiveAll = await screen.findByRole("button", { name: "歸檔全部可備份（3）" });
  await user.selectOptions(screen.getByLabelText("資產類型"), "video");
  expect(screen.queryByText("Still batch")).toBeNull();
  expect(screen.queryByText("Partial batch")).toBeNull();
  await user.click(archiveAll);
  expect(screen.getByText(/其中 1 筆影像資料夾仍有待標注影像/)).toBeVisible();
  await user.click(screen.getByRole("button", { name: "取消" }));
  expect(request).not.toHaveBeenCalledWith("/api/asset-queue/archive", expect.anything());
  await user.click(archiveAll);
  await user.click(screen.getByRole("button", { name: "確認全部歸檔" }));
  expect(request).toHaveBeenLastCalledWith("/api/asset-queue/archive", {
    method: "POST", body: JSON.stringify({ asset_ids: ["still", "movie", "partial"] }),
  });
  expect(await screen.findByText("已將 3 筆資產歸檔到本機。")).toBeVisible();
  await user.selectOptions(screen.getByLabelText("資產類型"), "image");
  expect(screen.queryByRole("checkbox", { name: "選取 Partial batch 以歸檔" })).toBeNull();
  await user.click(screen.getByRole("button", { name: "開啟下一筆待標注" }));
  expect(onOpenImage).toHaveBeenCalledWith("partial-manifest", "next-unlabeled");
});
