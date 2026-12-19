import { useState, type ComponentProps } from "react";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { DatasetAnalysis } from "./DatasetAnalysis";
import { analyzeDataset, EMPTY_ANALYSIS_FILTERS } from "./datasetAnalysisModel";
import type { Item } from "./types";

vi.mock("./ItemThumbnail", () => ({ ItemThumbnail: () => <span aria-hidden="true" /> }));
vi.mock("./AnalysisImagePreview", () => ({
  AnalysisImagePreview: ({ items, selectedId, onClose, onSelect }: ComponentProps<typeof import("./AnalysisImagePreview").AnalysisImagePreview>) => {
    const index = items.findIndex(({ item }) => item.item_id === selectedId);
    const next = items[index + 1];
    return <dialog open aria-label="影像預覽">
      {items[index]?.relativePath}
      {next && <button type="button" onClick={() => onSelect(next.item.item_id)}>下一張影像</button>}
      <button type="button" onClick={onClose}>關閉預覽</button>
    </dialog>;
  },
}));

const score = (value: number) => ({ label: "all", shape_type: "rectangle", points: [[0, 0], [10, 10]], score: value });
const items: Item[] = [
  { item_id: "mixed", name: "mixed.png", image_url: "/mixed.png", relative_folder: "all", shapes: [score(0.33), score(0.96)] },
  { item_id: "high", name: "high.png", image_url: "/high.png", shapes: [score(0.97)], review_status: "approved" },
  { item_id: "negative", name: "negative.png", image_url: "/negative.png", review_negative: true, review_status: "approved" },
];

describe("dataset analysis view", () => {
  it("uses chart selections and source filters to give actions the correct rows", async () => {
    const user = userEvent.setup();
    const onInspect = vi.fn();
    const onReview = vi.fn();
    const onExport = vi.fn();

    function Fixture() {
      const [filters, setFilters] = useState(EMPTY_ANALYSIS_FILTERS);
      const [selectedId, setSelectedId] = useState("high");
      const result = analyzeDataset(items, filters);
      return <DatasetAnalysis manifestId="set" result={result} filters={filters} onFiltersChange={setFilters}
        selectedId={selectedId} onSelectPreview={setSelectedId} onInspect={onInspect} onReview={onReview}
        onExport={() => onExport(result.samples.map(({ item }) => item.item_id))} onReleaseSlice={() => {}} />;
    }

    render(<Fixture />);
    expect(screen.getByRole("button", { name: "all 2 張影像" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "物件數" }));
    expect(screen.getByRole("button", { name: "all 3 個物件" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /0–<50% 1 張影像/ }));
    expect(within(screen.getByRole("region", { name: "影像樣本" })).getByRole("status")).toHaveTextContent("1 張影像");
    expect(screen.queryByRole("button", { name: "預覽影像 high.png" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "預覽影像 all/mixed.png" }));
    const preview = screen.getByRole("dialog", { name: "影像預覽" });
    expect(preview).toHaveTextContent("all/mixed.png");
    expect(onInspect).not.toHaveBeenCalled();
    await user.click(within(preview).getByRole("button", { name: "關閉預覽" }));
    await user.click(screen.getByRole("button", { name: "標注所選影像" }));
    await user.click(screen.getByRole("button", { name: "審核這批影像" }));
    await user.click(screen.getByRole("button", { name: "匯出分析 CSV" }));
    expect(onInspect).toHaveBeenCalledWith("mixed");
    expect(onReview).toHaveBeenCalledWith("mixed");
    expect(onExport).toHaveBeenCalledWith(["mixed"]);

    await user.click(screen.getByRole("button", { name: "移除信心區間篩選：0–<50%" }));
    await user.selectOptions(screen.getByRole("combobox", { name: "來源資料夾" }), "value:");
    expect(screen.queryByRole("button", { name: "預覽影像 all/mixed.png" })).not.toBeInTheDocument();
    await user.selectOptions(screen.getByRole("combobox", { name: "標籤" }), "value:all");
    expect(screen.getByRole("button", { name: "預覽影像 high.png" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "預覽影像 negative.png" })).not.toBeInTheDocument();
  });

  it("ranks and searches 80 labels without changing the pinned cohort until an exact label is selected", async () => {
    const user = userEvent.setup();
    const onFiltersChange = vi.fn();
    const labels = ["toaster", "toaster oven", ...Array.from({ length: 78 }, (_, index) => `class-${index + 1}`)];
    const manyItems: Item[] = labels.flatMap((label, index) => {
      const imageCount = index === 0 ? 1 : index === 79 ? 3 : 2;
      return Array.from({ length: imageCount }, (_, copy) => ({
        item_id: `image-${index}-${copy}`, name: `sample-${index}-${copy}.png`, image_url: "/image.png",
        shapes: [{ ...score(0.7), label }],
      }));
    });
    const pinnedIds = new Set(["image-79-0"]);

    function Fixture() {
      const [filters, setFilters] = useState(EMPTY_ANALYSIS_FILTERS);
      const [pinned, setPinned] = useState(true);
      return <DatasetAnalysis manifestId="large" filters={filters} result={analyzeDataset(manyItems, filters, pinned ? pinnedIds : undefined)}
        onFiltersChange={(next) => { onFiltersChange(next); setFilters(next); setPinned(false); }}
        selectedId="image-79-0" onSelectPreview={() => {}} onInspect={() => {}} onReview={() => {}} onExport={() => {}}
        onReleaseSlice={() => setPinned(false)} pinned={pinned} />;
    }

    render(<Fixture />);
    const chart = within(screen.getByRole("region", { name: "標籤分布" }));
    const bars = within(chart.getByRole("group", { name: "可篩選的標籤長條圖" }));
    expect(chart.getByRole("status")).toHaveTextContent("80 個有樣本標籤");
    expect(bars.getAllByRole("button")[0]).toHaveAccessibleName("class-78 3 張影像");
    await user.selectOptions(chart.getByRole("combobox", { name: "標籤數量排序" }), "least");
    expect(bars.getAllByRole("button")[0]).toHaveAccessibleName("toaster 1 張影像");
    await user.type(chart.getByRole("searchbox", { name: "搜尋標籤分布" }), "TOASTER");
    expect(chart.getByRole("status")).toHaveTextContent("符合 2 / 80 個有樣本標籤");
    expect(bars.getAllByRole("button")).toHaveLength(2);
    expect(onFiltersChange).not.toHaveBeenCalled();

    const samples = within(screen.getByRole("table", { name: "影像樣本" }));
    expect(samples.getByRole("button", { name: "預覽影像 sample-79-0.png" })).toBeInTheDocument();
    await user.click(bars.getByRole("button", { name: "toaster 1 張影像" }));
    expect(onFiltersChange).toHaveBeenCalledWith({ ...EMPTY_ANALYSIS_FILTERS, label: "toaster" });
    expect(samples.getByRole("button", { name: "預覽影像 sample-0-0.png" })).toBeInTheDocument();
    expect(samples.getAllByRole("row")).toHaveLength(2);
  });

  it("shows the current item in the sorted table and keeps unscored items below measured confidence", async () => {
    const user = userEvent.setup();
    render(<DatasetAnalysis manifestId="set" result={analyzeDataset(items, EMPTY_ANALYSIS_FILTERS)} filters={EMPTY_ANALYSIS_FILTERS}
      onFiltersChange={() => {}} selectedId="mixed" onSelectPreview={() => {}} onInspect={() => {}} onReview={() => {}} onExport={() => {}} onReleaseSlice={() => {}} />);

    const table = screen.getByRole("table", { name: "影像樣本" });
    expect(within(table).getByRole("button", { current: true, name: "預覽影像 all/mixed.png" })).toBeInTheDocument();
    await user.click(within(table).getByRole("button", { name: "依最低信心排序" }));
    expect(within(table).getByRole("columnheader", { name: "最低信心" })).toHaveAttribute("aria-sort", "ascending");
    expect(within(table).getAllByRole("row").slice(1).map((row) => row.textContent)).toEqual([
      expect.stringContaining("33%"), expect.stringContaining("97%"), expect.stringContaining("未計分"),
    ]);
    await user.click(within(table).getByRole("button", { name: "依最低信心排序" }));
    expect(within(table).getAllByRole("row").slice(1).map((row) => row.textContent)).toEqual([
      expect.stringContaining("97%"), expect.stringContaining("33%"), expect.stringContaining("未計分"),
    ]);
  });

  it("uses filename search with quick triage while keeping the search keyboard accessible", async () => {
    const user = userEvent.setup();

    function Fixture() {
      const [filters, setFilters] = useState(EMPTY_ANALYSIS_FILTERS);
      return <DatasetAnalysis manifestId="set" result={analyzeDataset(items, filters)} filters={filters}
        onFiltersChange={setFilters} selectedId="high" onSelectPreview={() => {}} onInspect={() => {}} onReview={() => {}} onExport={() => {}} onReleaseSlice={() => {}}
        savedSlices={<dialog open aria-label="儲存分析切片"><input aria-label="切片名稱" /></dialog>} />;
    }

    render(<Fixture />);
    const sampleStatus = within(screen.getByRole("region", { name: "影像樣本" })).getByRole("status");
    await user.keyboard("/");
    expect(screen.getByRole("searchbox", { name: "搜尋影像" })).toHaveFocus();
    await user.keyboard("ALL/");
    expect(sampleStatus).toHaveTextContent("1 張影像");
    expect(screen.getByRole("button", { name: "已退回 0 張影像" })).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "待審低信心 1 張影像" }));
    const triage = screen.getByRole("button", { name: "待審低信心 1 張影像", pressed: true });
    expect(triage).toBeInTheDocument();
    await user.keyboard("{Control>}k{/Control}");
    expect(screen.getByRole("searchbox", { name: "搜尋影像" })).toHaveFocus();
    await user.keyboard("HIGH");
    expect(sampleStatus).toHaveTextContent("0 張影像");
    expect(screen.getByRole("button", { name: "待審低信心 0 張影像", pressed: true })).toBeEnabled();
    await user.keyboard("{Escape}");
    expect(screen.getByRole("searchbox", { name: "搜尋影像" })).toHaveValue("");
    expect(sampleStatus).toHaveTextContent("1 張影像");
    expect(screen.getByRole("button", { name: "預覽影像 all/mixed.png" })).toBeInTheDocument();
    await user.click(screen.getByRole("textbox", { name: "切片名稱" }));
    await user.keyboard("{Control>}k{/Control}/");
    expect(screen.getByRole("textbox", { name: "切片名稱" })).toHaveFocus();
  });

  it("preserves the opening page after navigating across pages in preview", async () => {
    const user = userEvent.setup();
    const onInspect = vi.fn();
    const manyItems: Item[] = Array.from({ length: 17 }, (_, index) => ({
      item_id: `item-${index + 1}`, name: `sample-${index + 1}.png`, image_url: "/image.png",
    }));
    const result = analyzeDataset(manyItems, EMPTY_ANALYSIS_FILTERS);

    function Fixture() {
      const [selectedId, setSelectedId] = useState("item-1");
      return <DatasetAnalysis manifestId="set" result={result} filters={EMPTY_ANALYSIS_FILTERS}
        onFiltersChange={() => {}} selectedId={selectedId} onSelectPreview={setSelectedId} onInspect={onInspect}
        onReview={() => {}} onExport={() => {}} onReleaseSlice={() => {}} />;
    }

    render(<Fixture />);
    const opener = screen.getByRole("button", { name: "預覽影像 sample-16.png" });
    await user.click(opener);
    const preview = screen.getByRole("dialog", { name: "影像預覽" });
    await user.click(within(preview).getByRole("button", { name: "下一張影像" }));
    expect(preview).toHaveTextContent("sample-17.png");
    await user.click(within(preview).getByRole("button", { name: "關閉預覽" }));
    expect(opener).toBeInTheDocument();
    expect(screen.getByText("第 1–16 筆，共 17 筆")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "標注所選影像" }));
    expect(onInspect).toHaveBeenCalledWith("item-17");
  });
});
