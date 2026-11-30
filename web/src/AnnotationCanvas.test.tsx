import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ComponentProps } from "react";
import { AnnotationCanvas } from "./AnnotationCanvas";
import type { Annotation } from "./types";

const context = {
  clearRect: vi.fn(),
  drawImage: vi.fn(),
  beginPath: vi.fn(),
  moveTo: vi.fn(),
  lineTo: vi.fn(),
  closePath: vi.fn(),
  stroke: vi.fn(),
  fillRect: vi.fn(),
  strokeRect: vi.fn(),
  fillText: vi.fn(),
  measureText: vi.fn(() => ({ width: 16 })),
  save: vi.fn(),
  restore: vi.fn(),
  setLineDash: vi.fn(),
} as unknown as CanvasRenderingContext2D;

class MockImage {
  naturalWidth = 100;
  naturalHeight = 80;
  onload: (() => void) | null = null;
  set src(_value: string) {
    queueMicrotask(() => this.onload?.());
  }
}

class MockPointerEvent extends MouseEvent {
  pointerId: number;
  constructor(type: string, init: PointerEventInit = {}) {
    super(type, init);
    this.pointerId = init.pointerId ?? 1;
  }
}

function setup(annotation: Annotation, onChange = vi.fn(), props: Partial<ComponentProps<typeof AnnotationCanvas>> = {}) {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(context);
  Object.defineProperty(HTMLCanvasElement.prototype, "setPointerCapture", {
    value: vi.fn(),
    configurable: true,
  });
  vi.stubGlobal("Image", MockImage);
  vi.stubGlobal("PointerEvent", MockPointerEvent);
  render(
    <AnnotationCanvas
      itemKey="image-1"
      imageUrl="blob:test"
      annotation={annotation}
      labels={["scratch", "dent"]}
      onChange={onChange}
      {...props}
    />,
  );
  return onChange;
}

function canvasBounds(canvas: HTMLCanvasElement) {
  Object.defineProperty(canvas, "getBoundingClientRect", {
    value: () => ({ left: 0, top: 0, right: 100, bottom: 80, width: 100, height: 80, x: 0, y: 0, toJSON: () => ({}) }),
  });
}

describe("AnnotationCanvas", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("draws and undoes a rectangle without discarding a polygon", async () => {
    const polygon = { label: "region", shape_type: "polygon", points: [[1, 1], [8, 1], [8, 8]] };
    const onChange = setup({ version: "2.4.0", shapes: [polygon] });
    const canvas = await screen.findByLabelText("圖片與標注框") as HTMLCanvasElement;
    canvasBounds(canvas);
    expect(canvas).toHaveAttribute("width", "100");
    expect(canvas).toHaveAttribute("height", "80");

    fireEvent.pointerDown(canvas, { pointerId: 1, clientX: 10, clientY: 10 });
    fireEvent.pointerMove(canvas, { pointerId: 1, clientX: 50, clientY: 40 });
    fireEvent.pointerUp(canvas, { pointerId: 1, clientX: 50, clientY: 40 });

    await waitFor(() => expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({
      shapes: expect.arrayContaining([expect.objectContaining({ shape_type: "rectangle", label: "scratch", points: [[10, 10], [50, 40]] }), polygon]),
    })));
    fireEvent.click(screen.getByRole("button", { name: "復原" }));
    await waitFor(() => expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ shapes: [polygon] })));
  });

  it("moves and resizes the selected rectangle", async () => {
    const onChange = setup({
      imageWidth: 100,
      imageHeight: 80,
      shapes: [{ label: "scratch", shape_type: "rectangle", points: [[10, 10], [40, 40]] }],
    });
    const canvas = await screen.findByLabelText("圖片與標注框") as HTMLCanvasElement;
    canvasBounds(canvas);

    fireEvent.pointerDown(canvas, { pointerId: 1, clientX: 20, clientY: 20 });
    fireEvent.pointerMove(canvas, { pointerId: 1, clientX: 25, clientY: 25 });
    fireEvent.pointerUp(canvas, { pointerId: 1, clientX: 25, clientY: 25 });
    await waitFor(() => expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({
      shapes: [expect.objectContaining({ points: [[15, 15], [45, 45]] })],
    })));

    fireEvent.pointerDown(canvas, { pointerId: 2, clientX: 45, clientY: 45 });
    fireEvent.pointerMove(canvas, { pointerId: 2, clientX: 55, clientY: 55 });
    fireEvent.pointerUp(canvas, { pointerId: 2, clientX: 55, clientY: 55 });
    await waitFor(() => expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({
      shapes: [expect.objectContaining({ points: [[15, 15], [55, 55]] })],
    })));
  });

  it("assigns the selected rectangle with number shortcuts and searches for literal labels", async () => {
    const original = { label: "scratch", shape_type: "rectangle", score: 0.82, points: [[10, 10], [40, 40]], source: "human" };
    const polygon = { label: "region", shape_type: "polygon", points: [[1, 1], [8, 1], [8, 8]] };
    const onChange = setup({ imageWidth: 100, imageHeight: 80, shapes: [original, polygon] }, vi.fn(),
      { labels: ["scratch", "dent[2]", "<bright>"] });
    const canvas = await screen.findByLabelText("圖片與標注框");
    fireEvent.click(screen.getByRole("button", { name: "選取第 1 個框選" }));
    fireEvent.keyDown(canvas, { key: "2" });
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({
      shapes: [expect.objectContaining({ ...original, label: "dent[2]" }), polygon],
    }));
    expect(screen.getByLabelText("目前類別")).toHaveValue("dent[2]");
    fireEvent.keyDown(canvas, { key: "2", ctrlKey: true });
    expect(onChange).toHaveBeenCalledTimes(1);

    const search = screen.getByRole("searchbox", { name: "搜尋框選類別" });
    fireEvent.change(search, { target: { value: "<BR" } });
    expect(screen.getByRole("button", { name: "<bright>" })).toBeVisible();
    fireEvent.keyDown(search, { key: "Enter" });
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({
      shapes: [expect.objectContaining({ ...original, label: "<bright>" }), polygon],
    }));
    expect(canvas).toHaveFocus();
    expect(search).toHaveValue("");

    fireEvent.change(search, { target: { value: "[" } });
    expect(screen.getByRole("button", { name: "dent[2]" })).toBeVisible();
    fireEvent.keyDown(search, { key: "Escape" });
    expect(onChange).toHaveBeenCalledTimes(2);
    fireEvent.keyDown(canvas, { key: "z", ctrlKey: true });
    expect(screen.getByLabelText("第 1 個框選類別")).toHaveValue("dent[2]");
  });

  it("hides both caption types without hiding outlines and clears the pointer guide on leave", async () => {
    const rectangle = { label: "scratch", shape_type: "rectangle", points: [[10, 10], [40, 40]] };
    const suggestion = { label: "dent", shape_type: "rectangle", points: [[50, 40], [75, 65]] };
    const onChange = setup({ imageWidth: 100, imageHeight: 80, shapes: [rectangle] }, vi.fn(), { suggestionShapes: [suggestion] });
    const canvas = await screen.findByLabelText("圖片與標注框") as HTMLCanvasElement;
    canvasBounds(canvas);
    await waitFor(() => expect(context.fillText).toHaveBeenCalled());
    vi.mocked(context.fillText).mockClear();
    vi.mocked(context.strokeRect).mockClear();
    fireEvent.keyDown(canvas, { key: "l" });
    expect(screen.getByRole("button", { name: "顯示標籤" })).toHaveAttribute("aria-pressed", "false");
    expect(context.fillText).not.toHaveBeenCalled();
    expect(context.strokeRect).toHaveBeenCalledWith(10, 10, 30, 30);
    expect(context.strokeRect).toHaveBeenCalledWith(50, 40, 25, 25);

    fireEvent.click(screen.getByRole("button", { name: "十字輔助線" }));
    fireEvent.pointerMove(canvas, { clientX: 43, clientY: 35 });
    await waitFor(() => expect(context.lineTo).toHaveBeenCalledWith(43, 80));
    vi.mocked(context.lineTo).mockClear();
    const draws = vi.mocked(context.drawImage).mock.calls.length;
    fireEvent.pointerLeave(canvas);
    await waitFor(() => expect(vi.mocked(context.drawImage).mock.calls.length).toBeGreaterThan(draws));
    expect(context.lineTo).not.toHaveBeenCalled();
    expect(onChange).not.toHaveBeenCalled();
  });

  it("sweeps boxes below the three-pixel threshold and restores shapes and metadata on undo", async () => {
    const tiny = { label: "dent", shape_type: "rectangle", points: [[5, 5], [7, 17]], description: "Review this" };
    const boundary = { label: "scratch", shape_type: "rectangle", points: [[12, 12], [15, 15]], score: .91 };
    const polygon = { label: "region", shape_type: "polygon", points: [[1, 1], [2, 1], [2, 2]] };
    const onChange = setup({ imageWidth: 100, imageHeight: 80, shapes: [tiny, boundary, polygon] });
    const canvas = await screen.findByLabelText("圖片與標注框");
    const sweep = screen.getByRole("button", { name: "清理小框" });
    fireEvent.click(sweep);
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({
      shapes: [expect.objectContaining(boundary), polygon],
    }));
    expect(sweep).toBeDisabled();
    fireEvent.keyDown(canvas, { key: "z", metaKey: true });
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({
      shapes: [expect.objectContaining(tiny), expect.objectContaining(boundary), polygon],
    }));
    expect(sweep).toBeEnabled();
  });

  it("keeps the preview read-only for canvas shortcuts and cleanup", async () => {
    const onChange = setup({ imageWidth: 100, imageHeight: 80,
      shapes: [{ label: "scratch", shape_type: "rectangle", points: [[1, 1], [2, 5]] }],
    }, vi.fn(), { readOnly: true });
    const canvas = await screen.findByLabelText("圖片與標注框");
    fireEvent.click(screen.getByRole("button", { name: "選取第 1 個框選" }));
    fireEvent.keyDown(canvas, { key: "2" });
    expect(screen.getByRole("button", { name: "清理小框" })).toBeDisabled();
    expect(screen.getByRole("searchbox", { name: "搜尋框選類別" })).toBeDisabled();
    expect(onChange).not.toHaveBeenCalled();
  });
});
