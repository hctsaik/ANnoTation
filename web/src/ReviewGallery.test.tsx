import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ReviewGallery } from "./ReviewGallery";
import type { Item } from "./types";

vi.mock("./ItemThumbnail", () => ({
  ItemThumbnail: ({ itemId }: { itemId: string }) => <img data-testid={`thumbnail-${itemId}`} alt="" />,
}));

const items: Item[] = [
  { item_id: "mixed", name: "part.jpg", relative_folder: "line-a", image_url: "", width: 200, height: 100, classification: "NG", shapes: [
    { label: "scratch", shape_type: "rectangle", points: [[60, 70], [20, 40]] },
    { label: "dent", shape_type: "polygon", points: [[85, 20], [100, 30], [80, 60]] },
  ] },
  { item_id: "negative", name: "part.jpg", relative_folder: "line-b", image_url: "", review_negative: true, review_status: "approved" },
];

describe("review gallery", () => {
  beforeEach(() => localStorage.clear());

  it("routes each decision and selection to its own image even when file names collide", async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    const onReview = vi.fn();
    const { rerender } = render(<ReviewGallery manifestId="demo" items={items} selectedId="negative" onSelect={onSelect} onReview={onReview} />);
    expect(screen.getByRole("button", { name: "詳細檢視 line-b/part.jpg", current: true })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "詳細檢視 line-a/part.jpg" }));
    await user.click(screen.getByRole("button", { name: "核准 line-a/part.jpg" }));
    await user.click(screen.getByRole("button", { name: "退回 line-b/part.jpg" }));
    expect(onSelect).toHaveBeenCalledWith("mixed");
    expect(onReview.mock.calls).toEqual([["mixed", "approved"], ["negative", "rejected"]]);
    expect(screen.getByRole("button", { name: "核准 line-b/part.jpg" })).toBeDisabled();
    expect(screen.getByText("已確認負樣本")).toBeInTheDocument();
    expect(screen.getByText("分類 · NG")).toBeInTheDocument();
    rerender(<ReviewGallery manifestId="demo" items={items.slice(0, 1)} selectedId="mixed" readOnly onSelect={onSelect} onReview={onReview} />);
    expect(screen.getAllByRole("listitem")).toHaveLength(1);
    expect(screen.getByRole("button", { name: "詳細檢視 line-a/part.jpg" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "核准 line-a/part.jpg" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "退回 line-a/part.jpg" })).toBeDisabled();
  });

  it("correctly positions drawable shapes, ignores misaligned thumbnails, and remembers display preferences", async () => {
    const user = userEvent.setup();
    const props = { manifestId: "demo", items, selectedId: "mixed", onSelect: vi.fn(), onReview: vi.fn() };
    const { container, unmount } = render(<ReviewGallery {...props} />);
    const image = screen.getByTestId("thumbnail-mixed");
    let height = 160;
    Object.defineProperty(image, "naturalWidth", { value: 160 });
    Object.defineProperty(image, "naturalHeight", { get: () => height });
    fireEvent.load(image);
    expect(container.querySelector(".review-gallery-overlay")).not.toBeInTheDocument();

    height = 80;
    fireEvent.load(image);
    expect(container.querySelector(".review-gallery-overlay")).toHaveAttribute("viewBox", "0 0 200 100");
    expect(container.querySelector(".review-gallery-overlay rect")).toHaveAttribute("x", "20");
    expect(container.querySelector(".review-gallery-overlay polygon")).toHaveAttribute("points", "85,20 100,30 80,60");

    const display = within(screen.getByRole("group", { name: "圖庫顯示設定" }));
    await user.click(display.getByRole("checkbox", { name: "顯示標注框" }));
    expect(container.querySelector(".review-gallery-overlay")).not.toBeInTheDocument();
    await user.selectOptions(display.getByRole("combobox", { name: "每行圖片數" }), "6");
    expect(screen.getByRole("list", { name: "目前頁面影像" }).style.getPropertyValue("--review-gallery-columns")).toBe("6");
    unmount();
    render(<ReviewGallery {...props} />);
    expect(screen.getByRole("combobox", { name: "每行圖片數" })).toHaveValue("6");
    expect(screen.getByRole("checkbox", { name: "顯示標注框" })).not.toBeChecked();
  });
});
