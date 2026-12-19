import { useState } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ConfidenceFilter, type ConfidenceFilterMode } from "./ConfidenceControls";

function Harness({ scoredCount = 12, unscoredCount = 3 }: { scoredCount?: number; unscoredCount?: number }) {
  const [mode, setMode] = useState<ConfidenceFilterMode>("all");
  const [percentile, setPercentile] = useState(20);
  const [threshold, setThreshold] = useState(50);
  const [range, setRange] = useState({ min: 40, max: 60 });
  const [sortLowest, setSortLowest] = useState(false);
  return <ConfidenceFilter mode={mode} percentile={percentile} threshold={threshold} rangeMin={range.min} rangeMax={range.max} sortLowest={sortLowest}
    matchingCount={4} scoredCount={scoredCount} unscoredCount={unscoredCount} cutoff={0.35}
    onModeChange={setMode} onPercentileChange={setPercentile} onThresholdChange={setThreshold}
    onRangeChange={(min, max) => setRange({ min, max })}
    onSortLowestChange={setSortLowest} />;
}

describe("object confidence filter", () => {
  it("offers a ranked image percentage with a clear denominator and tied-score explanation", () => {
    render(<Harness />);
    expect(screen.getByLabelText("物件模型分數")).toHaveValue("all");
    expect(screen.queryByLabelText("最低影像比例")).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("物件模型分數"), { target: { value: "percentile" } });
    expect(screen.getByLabelText("最低影像比例")).toHaveValue(20);
    expect(screen.getByText(/搜尋及其他篩選後的有分數影像為基數/)).toHaveTextContent("同分會一併納入");
    expect(screen.getByText(/目前分界/)).toHaveTextContent("35%");
    expect(screen.getByText(/符合 4 張/)).toHaveTextContent("有分數 12 張 · 無分數 3 張");
    fireEvent.change(screen.getByLabelText("最低影像比例"), { target: { value: "30" } });
    expect(screen.getByLabelText("最低影像比例")).toHaveValue(30);
    fireEvent.change(screen.getByLabelText("物件分數排序"), { target: { value: "lowest" } });
    expect(screen.getByLabelText("物件分數排序")).toHaveValue("lowest");
  });

  it("accepts an adjustable threshold and keeps invalid input from changing it", () => {
    const onThresholdChange = vi.fn();
    render(<ConfidenceFilter mode="threshold" percentile={20} threshold={50} rangeMin={40} rangeMax={60} sortLowest={false}
      matchingCount={2} scoredCount={8} unscoredCount={1}
      onModeChange={vi.fn()} onPercentileChange={vi.fn()} onThresholdChange={onThresholdChange}
      onRangeChange={vi.fn()} onSortLowestChange={vi.fn()} />);
    const input = screen.getByLabelText("分數門檻");
    fireEvent.change(input, { target: { value: "70" } });
    expect(onThresholdChange).toHaveBeenCalledWith(70);
    fireEvent.change(input, { target: { value: "101" } });
    expect(onThresholdChange).toHaveBeenCalledTimes(1);
    expect(input).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByText("請輸入 0 到 100 的數字。")).toBeInTheDocument();
    fireEvent.blur(input);
    expect(input).toHaveValue(50);
  });

  it("reports a dataset without object scores separately from zero confidence", () => {
    render(<Harness scoredCount={0} unscoredCount={7} />);
    expect(screen.getByText(/目前沒有物件分數，可先執行 AI 預標注/)).toBeInTheDocument();
    expect(screen.getByText(/符合 4 張/)).toHaveTextContent("有分數 0 張 · 無分數 7 張");
    fireEvent.change(screen.getByLabelText("物件模型分數"), { target: { value: "unscored" } });
    expect(screen.getByLabelText("物件模型分數")).toHaveValue("unscored");
    expect(screen.getByText(/空白影像也會列出/)).toBeInTheDocument();
    expect(screen.queryByLabelText("分數門檻")).not.toBeInTheDocument();
  });

  it("disables settings during workspace restoration", () => {
    render(<ConfidenceFilter mode="percentile" percentile={20} threshold={50} rangeMin={40} rangeMax={60} sortLowest={false}
      matchingCount={0} scoredCount={0} unscoredCount={0} disabled
      onModeChange={vi.fn()} onPercentileChange={vi.fn()} onThresholdChange={vi.fn()}
      onRangeChange={vi.fn()} onSortLowestChange={vi.fn()} />);
    expect(screen.getByLabelText("物件模型分數")).toBeDisabled();
    expect(screen.getByLabelText("物件分數排序")).toBeDisabled();
    expect(screen.getByLabelText("最低影像比例")).toBeDisabled();
  });

  it("allows inclusive configurable ranges and explains how they relate to alarms and prediction thresholds", () => {
    render(<Harness />);
    fireEvent.change(screen.getByLabelText("物件模型分數"), { target: { value: "range" } });
    expect(screen.getByLabelText("區間下限")).toHaveValue(40);
    expect(screen.getByLabelText("區間上限")).toHaveValue(60);
    const help = screen.getByText(/任一有分數物件落在區間/);
    expect(help).toHaveTextContent("含上下限");
    fireEvent.change(screen.getByLabelText("物件分數排序"), { target: { value: "lowest" } });
    expect(help).toHaveTextContent("依區間內最低分排序");
    const details = screen.getByText("分數與警報說明").closest("details");
    expect(details).not.toHaveAttribute("open");
    expect(details).toHaveTextContent("不會變更實際警報");
    expect(details).toHaveTextContent("推論門檻而遭過濾的預測不會出現");
    expect(screen.getByRole("option", { name: "區間內最低分優先" })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("區間下限"), { target: { value: "0" } });
    fireEvent.change(screen.getByLabelText("區間上限"), { target: { value: "100" } });
    expect(screen.getByText(/尚未套用輸入/)).toHaveTextContent("目前仍使用 40%～60%");
    fireEvent.click(screen.getByRole("button", { name: "套用區間" }));
    expect(screen.getByLabelText("區間下限")).toHaveValue(0);
    expect(screen.getByLabelText("區間上限")).toHaveValue(100);
  });

  it("keeps invalid drafts without applying them and accepts either edit order", () => {
    const onRangeChange = vi.fn();
    render(<ConfidenceFilter mode="range" percentile={20} threshold={50} rangeMin={40} rangeMax={60}
      sortLowest={false} matchingCount={3} scoredCount={4} unscoredCount={1}
      onModeChange={vi.fn()} onPercentileChange={vi.fn()} onThresholdChange={vi.fn()}
      onRangeChange={onRangeChange} onSortLowestChange={vi.fn()} />);
    const min = screen.getByLabelText("區間下限");
    const max = screen.getByLabelText("區間上限");
    fireEvent.change(min, { target: { value: "8" } });
    expect(onRangeChange).not.toHaveBeenCalled();
    expect(screen.getByText(/尚未套用輸入/)).toHaveTextContent("目前仍使用 40%～60%");
    fireEvent.change(min, { target: { value: "80" } });
    fireEvent.blur(min);
    expect(min).toHaveValue(80);
    expect(min).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByText(/區間下限不可高於上限/)).toHaveTextContent("目前仍使用 40%～60%");
    expect(onRangeChange).not.toHaveBeenCalled();
    fireEvent.change(max, { target: { value: "90" } });
    expect(onRangeChange).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "套用區間" }));
    expect(onRangeChange).toHaveBeenCalledWith(80, 90);
    fireEvent.change(max, { target: { value: "101" } });
    expect(onRangeChange).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/請輸入 0 到 100 的數字/)).toHaveTextContent("未套用");
    expect(screen.getByRole("button", { name: "套用區間" })).toBeDisabled();
    fireEvent.change(max, { target: { value: "80" } });
    fireEvent.keyDown(max, { key: "Enter" });
    expect(onRangeChange).toHaveBeenLastCalledWith(80, 80);
  });
});
