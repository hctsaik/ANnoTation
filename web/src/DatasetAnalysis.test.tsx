import { useState } from "react";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { DatasetAnalysis } from "./DatasetAnalysis";
import { analyzeDataset, EMPTY_ANALYSIS_FILTERS } from "./datasetAnalysisModel";
import type { Item } from "./types";

vi.mock("./ItemThumbnail", () => ({ ItemThumbnail: () => <span aria-hidden="true" /> }));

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
      const result = analyzeDataset(items, filters);
      return <DatasetAnalysis manifestId="set" result={result} filters={filters} onFiltersChange={setFilters}
        selectedId="high" onInspect={onInspect} onReview={onReview} onExport={() => onExport(result.samples.map(({ item }) => item.item_id))}
        onReleaseSlice={() => {}} />;
    }

    render(<Fixture />);
    expect(screen.getByRole("button", { name: "all 2 張影像" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "物件數" }));
    expect(screen.getByRole("button", { name: "all 3 個物件" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /0–<50% 1 張影像/ }));
    expect(screen.getByRole("status")).toHaveTextContent("1 張影像");
    expect(screen.queryByRole("button", { name: "檢視影像 high.png" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "檢視影像 all/mixed.png" }));
    await user.click(screen.getByRole("button", { name: "審核這批影像" }));
    await user.click(screen.getByRole("button", { name: "匯出分析 CSV" }));
    expect(onInspect).toHaveBeenCalledWith("mixed");
    expect(onReview).toHaveBeenCalledWith("mixed");
    expect(onExport).toHaveBeenCalledWith(["mixed"]);

    await user.click(screen.getByRole("button", { name: "移除信心區間篩選：0–<50%" }));
    await user.selectOptions(screen.getByRole("combobox", { name: "來源資料夾" }), "value:");
    expect(screen.queryByRole("button", { name: "檢視影像 all/mixed.png" })).not.toBeInTheDocument();
    await user.selectOptions(screen.getByRole("combobox", { name: "標籤" }), "value:all");
    expect(screen.getByRole("button", { name: "檢視影像 high.png" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "檢視影像 negative.png" })).not.toBeInTheDocument();
  });

  it("shows the current item in the sorted table and keeps unscored items below measured confidence", async () => {
    const user = userEvent.setup();
    render(<DatasetAnalysis manifestId="set" result={analyzeDataset(items, EMPTY_ANALYSIS_FILTERS)} filters={EMPTY_ANALYSIS_FILTERS}
      onFiltersChange={() => {}} selectedId="mixed" onInspect={() => {}} onReview={() => {}} onExport={() => {}} onReleaseSlice={() => {}} />);

    const table = screen.getByRole("table", { name: "影像樣本" });
    expect(within(table).getByRole("button", { current: true, name: "檢視影像 all/mixed.png" })).toBeInTheDocument();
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
});
