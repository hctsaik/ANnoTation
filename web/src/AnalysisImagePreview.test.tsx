import { useState } from "react";
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AnalysisImagePreview } from "./AnalysisImagePreview";
import { deriveAnalysisSample } from "./datasetAnalysisModel";
import type { Item } from "./types";

const mocks = vi.hoisted(() => ({
  detail: vi.fn(),
  loadImageUrl: vi.fn(),
  revokeObjectURL: vi.fn(),
}));
vi.mock("./api", () => ({ api: { detail: mocks.detail }, loadImageUrl: mocks.loadImageUrl }));
vi.mock("./AnnotationCanvas", () => ({
  AnnotationCanvas: ({ imageUrl, readOnly, showStoredShapes }: { imageUrl: string; readOnly: boolean; showStoredShapes: boolean }) =>
    <div role="img" aria-label={`${readOnly ? "唯讀影像" : "編輯畫布"} ${imageUrl}`} tabIndex={0} data-stored-shapes={showStoredShapes} />,
}));

const items: Item[] = [
  { item_id: "scratch", name: "first.png", image_url: "", relative_folder: "lot-1",
    shapes: [{ label: "scratch", shape_type: "rectangle", score: .37, points: [[2, 4], [10, 14]] }] },
  { item_id: "negative", name: "second.png", image_url: "", review_status: "approved", review_negative: true, shapes: [] },
];
const samples = items.map(deriveAnalysisSample);

function Fixture({ onInspect = () => {}, onReview = () => {} }: {
  onInspect?: (itemId: string) => void;
  onReview?: (itemId: string) => void;
}) {
  const [selectedId, setSelectedId] = useState("");
  return <>
    <button type="button" onClick={() => setSelectedId(items[0].item_id)}>預覽第一張影像</button>
    {selectedId && <AnalysisImagePreview manifestId="dataset" items={samples} selectedId={selectedId}
      onSelect={setSelectedId} onClose={() => setSelectedId("")} onInspect={onInspect} onReview={onReview} />}
  </>;
}

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(HTMLDialogElement.prototype, {
    showModal(this: HTMLDialogElement) { this.setAttribute("open", ""); },
    close(this: HTMLDialogElement) { this.removeAttribute("open"); },
  });
  vi.stubGlobal("URL", Object.assign(class extends URL {}, { revokeObjectURL: mocks.revokeObjectURL }));
  mocks.loadImageUrl.mockImplementation(async (_manifestId: string, itemId: string) => `blob:${itemId}`);
  mocks.detail.mockImplementation(async (_manifestId: string, itemId: string) => {
    const item = items.find((candidate) => candidate.item_id === itemId)!;
    return { item, annotation: { shapes: item.shapes ?? [] } };
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("analysis sample preview", () => {
  it("moves only through the filtered samples and returns focus on Escape", async () => {
    const user = userEvent.setup();
    const onInspect = vi.fn();
    const onReview = vi.fn();
    render(<Fixture onInspect={onInspect} onReview={onReview} />);
    const opener = screen.getByRole("button", { name: "預覽第一張影像" });
    await user.click(opener);
    const dialog = screen.getByRole("dialog", { name: "first.png" });
    expect(within(dialog).getByRole("button", { name: "關閉預覽" })).toHaveFocus();
    expect(within(dialog).getByRole("button", { name: "上一張影像" })).toHaveAttribute("aria-disabled", "true");
    const canvas = await within(dialog).findByRole("img", { name: "唯讀影像 blob:scratch" });
    expect(canvas).toHaveAttribute("data-stored-shapes", "true");
    expect(within(dialog).getByRole("list", { name: "物件及信心度" })).toHaveTextContent("37%");
    const overlay = within(dialog).getByRole("checkbox", { name: "顯示標注" });
    await user.click(overlay);
    expect(canvas).toHaveAttribute("data-stored-shapes", "false");

    canvas.focus();
    await user.keyboard("{ArrowRight}");
    expect(await screen.findByRole("dialog", { name: "second.png" })).toBeVisible();
    expect(await within(dialog).findByRole("img", { name: "唯讀影像 blob:negative" })).toHaveAttribute("data-stored-shapes", "false");
    expect(within(dialog).getByText("已確認負樣本")).toBeVisible();
    expect(within(dialog).getByRole("button", { name: "下一張影像" })).toHaveAttribute("aria-disabled", "true");
    expect(within(dialog).getByRole("button", { name: "下一張影像" })).toHaveFocus();
    await user.click(within(dialog).getByRole("button", { name: "下一張影像" }));
    expect(mocks.loadImageUrl).toHaveBeenCalledTimes(2);
    await user.click(within(dialog).getByRole("button", { name: "開啟標注工作台" }));
    await user.click(within(dialog).getByRole("button", { name: "前往審核這張影像" }));
    expect(onInspect).toHaveBeenCalledWith("negative");
    expect(onReview).toHaveBeenCalledWith("negative");

    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(opener).toHaveFocus();
    expect(mocks.revokeObjectURL.mock.calls).toEqual([["blob:scratch"], ["blob:negative"]]);
  });

  it("revokes late images and retries a missing source with the same selected sample", async () => {
    const user = userEvent.setup();
    let resolveFirst!: (url: string) => void;
    mocks.loadImageUrl.mockReturnValueOnce(new Promise<string>((resolve) => { resolveFirst = resolve; }))
      .mockRejectedValueOnce(new Error("source unavailable"));
    render(<Fixture />);
    await user.click(screen.getByRole("button", { name: "預覽第一張影像" }));
    expect(screen.getByRole("status")).toHaveTextContent("載入影像與標注中");
    await user.keyboard("{ArrowRight}");
    expect(await screen.findByText("無法讀取原始影像")).toBeVisible();
    await act(async () => { resolveFirst("blob:outdated"); });
    expect(mocks.revokeObjectURL).toHaveBeenCalledWith("blob:outdated");
    expect(screen.queryByRole("img", { name: /outdated/ })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "重試載入" }));
    expect(await screen.findByRole("img", { name: "唯讀影像 blob:negative" })).toBeVisible();
  });
});
