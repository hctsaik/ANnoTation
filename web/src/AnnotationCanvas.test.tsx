import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ComponentProps } from "react";
import { AnnotationCanvas } from "./AnnotationCanvas";
import type { Annotation } from "./types";

const context = {
  clearRect: vi.fn(),
  drawImage: vi.fn(),
  getImageData: vi.fn(() => ({ data: new Uint8ClampedArray([60, 80, 100, 255, 180, 160, 140, 255]) })),
  putImageData: vi.fn(),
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

async function studioCanvas() {
  const canvas = await screen.findByLabelText("圖片與標注框") as HTMLCanvasElement;
  canvasBounds(canvas);
  vi.spyOn(canvas.parentElement!, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 124, 104));
  fireEvent(window, new Event("resize"));
  await waitFor(() => expect(canvas).toHaveStyle({ width: "100px" }));
  return canvas;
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

    const search = screen.getByRole("combobox", { name: "搜尋框選類別" });
    fireEvent.change(search, { target: { value: "<BR" } });
    expect(within(screen.getByRole("listbox")).getByRole("option", { name: "<bright>" })).toBeVisible();
    fireEvent.keyDown(search, { key: "Enter" });
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({
      shapes: [expect.objectContaining({ ...original, label: "<bright>" }), polygon],
    }));
    expect(canvas).toHaveFocus();
    expect(search).toHaveValue("");

    fireEvent.change(search, { target: { value: "[" } });
    expect(within(screen.getByRole("listbox")).getByRole("option", { name: "dent[2]" })).toBeVisible();
    fireEvent.keyDown(search, { key: "Escape" });
    expect(onChange).toHaveBeenCalledTimes(2);
    fireEvent.keyDown(canvas, { key: "z", ctrlKey: true });
    expect(screen.getByLabelText("第 1 個框選類別")).toHaveValue("dent[2]");
  });

  it("navigates long class search results without leaving the input or consuming IME keys", async () => {
    const original = { label: "scratch", shape_type: "rectangle", points: [[10, 10], [40, 40]] };
    const classes = Array.from({ length: 80 }, (_, index) => `設備異常-${String(index + 1).padStart(2, "0")}`);
    const onChange = setup({ imageWidth: 100, imageHeight: 80, shapes: [original] }, vi.fn(), { labels: [original.label, ...classes] });
    const canvas = await screen.findByLabelText("圖片與標注框");
    fireEvent.click(screen.getByRole("button", { name: "選取第 1 個框選" }));
    fireEvent.keyDown(canvas, { key: "/" });
    const search = screen.getByRole("combobox", { name: "搜尋框選類別" });
    expect(search).toHaveFocus();
    fireEvent.change(search, { target: { value: "設備異常" } });
    const results = screen.getByRole("listbox", { name: "符合的框選類別" });
    const options = within(results);
    const first = options.getByRole("option", { name: classes[0] });
    const second = options.getByRole("option", { name: classes[1] });
    const last = options.getByRole("option", { name: classes[79] });
    Object.defineProperty(results, "clientHeight", { value: 120 });
    Object.defineProperties(last, { offsetTop: { value: 1580 }, offsetHeight: { value: 20 } });
    expect(search).toHaveAttribute("aria-activedescendant", first.id);
    fireEvent.keyDown(search, { key: "ArrowDown" });
    expect(second).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(search, { key: "ArrowUp", isComposing: true });
    fireEvent.keyDown(search, { key: "Enter", isComposing: true });
    fireEvent.keyDown(search, { key: "Escape", keyCode: 229 });
    expect(search).toHaveFocus();
    expect(search).toHaveAttribute("aria-activedescendant", second.id);
    expect(onChange).not.toHaveBeenCalled();

    fireEvent.keyDown(search, { key: "ArrowUp" });
    fireEvent.keyDown(search, { key: "ArrowUp" });
    expect(search).toHaveAttribute("aria-activedescendant", last.id);
    expect(last).toHaveAttribute("aria-selected", "true");
    expect(results.scrollTop).toBe(1480);
    fireEvent.keyDown(search, { key: "Enter" });
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({
      shapes: [expect.objectContaining({ ...original, label: classes[79] })],
    }));
    expect(canvas).toHaveFocus();
    expect(search).toHaveAttribute("aria-expanded", "false");

    fireEvent.keyDown(canvas, { key: "/" });
    fireEvent.change(search, { target: { value: "設備異常-0" } });
    expect(within(screen.getByRole("listbox")).getByRole("option", { name: classes[0] })).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(search, { key: "Escape" });
    expect(canvas).toHaveFocus();
    expect(onChange).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(canvas, { key: "/" });
    fireEvent.change(search, { target: { value: "設備異常-0" } });
    fireEvent.click(within(screen.getByRole("listbox")).getByRole("option", { name: classes[2] }));
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({
      shapes: [expect.objectContaining({ ...original, label: classes[2] })],
    }));
    expect(canvas).toHaveFocus();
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
    expect(screen.getByRole("combobox", { name: "搜尋框選類別" })).toBeDisabled();
    expect(onChange).not.toHaveBeenCalled();
  });

  it("leaves ordinary wheel scroll and browser shortcuts alone", async () => {
    setup({ imageWidth: 100, imageHeight: 80, shapes: [] }, vi.fn(), { studio: true });
    const canvas = await screen.findByLabelText("圖片與標注框");
    expect(fireEvent.wheel(canvas, { deltaY: -100 })).toBe(true);
    expect(screen.getByText("100%")).toBeVisible();
    expect(fireEvent.wheel(canvas, { deltaY: -100, ctrlKey: true })).toBe(false);
    expect(screen.getByText("110%")).toBeVisible();
    expect(fireEvent.keyDown(canvas, { key: "f", metaKey: true })).toBe(true);
    expect(screen.getByText("110%")).toBeVisible();
    fireEvent.keyDown(canvas, { key: "f" });
    expect(screen.getByText("100%")).toBeVisible();
  });

  it("rejects right-button and extra pointers and cancels a draft on Escape", async () => {
    const stored = { label: "scratch", shape_type: "rectangle", points: [[10, 10], [40, 40]] };
    const onChange = setup({ imageWidth: 100, imageHeight: 80, shapes: [stored] });
    const canvas = await screen.findByLabelText("圖片與標注框") as HTMLCanvasElement;
    canvasBounds(canvas);

    fireEvent.pointerDown(canvas, { pointerId: 1, button: 2, clientX: 50, clientY: 20 });
    fireEvent.pointerMove(canvas, { pointerId: 1, clientX: 70, clientY: 50 });
    fireEvent.pointerUp(canvas, { pointerId: 1, button: 2 });
    expect(onChange).not.toHaveBeenCalled();

    fireEvent.pointerDown(canvas, { pointerId: 2, shiftKey: true, clientX: 20, clientY: 20 });
    fireEvent.pointerMove(canvas, { pointerId: 2, clientX: 35, clientY: 35 });
    fireEvent.pointerDown(canvas, { pointerId: 3, clientX: 50, clientY: 20 });
    fireEvent.pointerUp(canvas, { pointerId: 3 });
    expect(screen.getByLabelText("第 2 個框選類別")).toBeVisible();
    fireEvent.keyDown(canvas, { key: "Escape" });
    fireEvent.pointerUp(canvas, { pointerId: 2 });
    expect(screen.queryByLabelText("第 2 個框選類別")).not.toBeInTheDocument();
    expect(onChange).not.toHaveBeenCalled();

    fireEvent.pointerDown(canvas, { pointerId: 4, shiftKey: true, clientX: 20, clientY: 20 });
    fireEvent.pointerMove(canvas, { pointerId: 4, clientX: 35, clientY: 35 });
    fireEvent.pointerUp(canvas, { pointerId: 4 });
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({
      shapes: [expect.objectContaining(stored), expect.objectContaining({ points: [[20, 20], [35, 35]] })],
    }));
  });

  it("keeps selection in the object inspector and returns to the canvas on demand", async () => {
    const objectListTarget = document.createElement("div");
    document.body.appendChild(objectListTarget);
    try {
      const box = { label: "scratch", shape_type: "rectangle", points: [[10, 10], [40, 40]] };
      setup({ imageWidth: 100, imageHeight: 80, shapes: [box] }, vi.fn(), { studio: true, objectListTarget });
      const canvas = await screen.findByLabelText("圖片與標注框");
      const select = screen.getByRole("button", { name: "選取第 1 個框選" });
      expect(objectListTarget).toContainElement(select);
      select.focus();
      fireEvent.click(select);
      expect(select).toHaveFocus();
      expect(select).toHaveAttribute("aria-pressed", "true");
      fireEvent.click(screen.getByRole("button", { name: "聚焦畫布" }));
      expect(canvas).toHaveFocus();
      fireEvent.keyDown(canvas, { key: "h" });
      expect(screen.getByRole("button", { name: "平移" })).toHaveAttribute("aria-pressed", "true");
      fireEvent.keyDown(canvas, { key: "v" });
      expect(screen.getByRole("button", { name: "平移" })).toHaveAttribute("aria-pressed", "false");
      expect(screen.getByRole("button", { name: "選取" })).toHaveAttribute("aria-pressed", "true");
    } finally {
      objectListTarget.remove();
    }
  });

  it("cycles overlapping rectangles and visible classes while keeping Tab available for focus navigation", async () => {
    const small = { label: "scratch", shape_type: "rectangle", points: [[20, 20], [64, 60]] };
    const large = { label: "dent", shape_type: "rectangle", points: [[5, 5], [90, 70]] };
    const onChange = setup({ shapes: [small, large] }, vi.fn(), { studio: true });
    const canvas = await studioCanvas();
    const smallRow = screen.getByRole("button", { name: "選取第 1 個框選" });
    const largeRow = screen.getByRole("button", { name: "選取第 2 個框選" });
    const clickOverlap = (altKey = false) => {
      const position = { pointerId: 2, clientX: 38, clientY: 36, altKey };
      fireEvent.pointerDown(canvas, position);
      fireEvent.pointerUp(canvas, position);
    };

    clickOverlap();
    expect(smallRow).toHaveAttribute("aria-pressed", "true");
    clickOverlap();
    expect(largeRow).toHaveAttribute("aria-pressed", "true");
    clickOverlap(true);
    expect(smallRow).toHaveAttribute("aria-pressed", "true");
    expect(fireEvent.keyDown(canvas, { key: "Tab" })).toBe(true);

    fireEvent.click(screen.getByText("類別顯示"));
    fireEvent.click(screen.getByRole("checkbox", { name: "顯示「scratch」" }));
    expect(smallRow).toBeDisabled();
    expect(smallRow).toHaveAttribute("aria-pressed", "false");
    fireEvent.keyDown(canvas, { key: "]" });
    expect(largeRow).toHaveAttribute("aria-pressed", "true");

    const solo = screen.getByRole("button", { name: "只顯示「scratch」" });
    fireEvent.click(solo);
    expect(solo).toHaveAttribute("aria-pressed", "true");
    expect(largeRow).toBeDisabled();
    fireEvent.keyDown(canvas, { key: "[" });
    expect(smallRow).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(solo);
    expect(smallRow).toBeDisabled();
    expect(largeRow).toBeEnabled();
    expect(onChange).not.toHaveBeenCalled();
  });

  it("can zoom a tiny saved rectangle beyond eight times without changing its geometry", async () => {
    const tiny = { label: "scratch", shape_type: "rectangle", points: [[22, 12], [23, 13]] };
    const onChange = setup({ shapes: [tiny] }, vi.fn(), { studio: true });
    const canvas = await studioCanvas();
    Object.defineProperties(canvas.parentElement!, {
      clientWidth: { value: 124 },
      clientHeight: { value: 104 },
    });
    fireEvent.click(screen.getByRole("button", { name: "選取第 1 個框選" }));
    fireEvent.keyDown(canvas, { key: "z" });
    expect(screen.getByText("4000%")).toBeVisible();
    expect(canvas).toHaveAttribute("width", "100");
    expect(canvas).toHaveStyle({ width: "4000px" });
    expect(onChange).not.toHaveBeenCalled();
  });

  it("writes layer order to the annotation and preserves geometry and metadata through undo and redo", async () => {
    const polygon = { label: "region", shape_type: "polygon", points: [[1, 1], [8, 1], [8, 8]] };
    const scratch = { label: "scratch", shape_type: "rectangle", points: [[20, 20], [64, 60]], group_id: 7, score: 0.9, flags: { verified: true } };
    const dent = { label: "dent", shape_type: "rectangle", points: [[5, 5], [90, 70]], attributes: { side: "left" } };
    const onChange = setup({ shapes: [polygon, scratch, dent] }, vi.fn(), { studio: true });
    const canvas = await studioCanvas();
    fireEvent.click(screen.getByRole("button", { name: "選取第 1 個框選" }));
    fireEvent.click(screen.getByText("輔助"));
    fireEvent.click(screen.getByRole("button", { name: "移到最上層" }));
    const order = (...shapes: Annotation["shapes"]) => expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({
      shapes: [polygon, ...shapes.map((shape) => expect.objectContaining(shape))],
    }));
    order(dent, scratch);
    fireEvent.keyDown(canvas, { key: "[", ctrlKey: true });
    order(scratch, dent);
    fireEvent.click(screen.getByRole("button", { name: "復原" }));
    order(dent, scratch);
    fireEvent.click(screen.getByRole("button", { name: "重做" }));
    order(scratch, dent);
  });

  it("switches to untouched original pixels and enhances only the image beneath annotations", async () => {
    const box = { label: "scratch", shape_type: "rectangle", points: [[10, 10], [40, 40]] };
    const onChange = setup({ shapes: [box] }, vi.fn(), { studio: true });
    const canvas = await studioCanvas();
    fireEvent.click(screen.getByText("輔助"));
    vi.mocked(context.strokeRect).mockClear();
    const enhance = screen.getByRole("button", { name: "強化對比與飽和度" });
    fireEvent.keyDown(window, { key: "c" });
    expect(enhance).toHaveAttribute("aria-pressed", "true");
    expect(context.putImageData).toHaveBeenCalledExactlyOnceWith({ data: new Uint8ClampedArray([0, 34, 115, 255, 255, 201, 122, 255]) }, 0, 0);
    expect(context.drawImage).toHaveBeenLastCalledWith(expect.any(HTMLCanvasElement), 0, 0, 100, 80);
    expect(context.strokeRect).toHaveBeenCalledWith(10, 10, 30, 30);

    vi.mocked(context.strokeRect).mockClear();
    fireEvent.click(screen.getByRole("button", { name: "原圖" }));
    expect(canvas).toHaveAccessibleName("原始影像");
    expect(context.drawImage).toHaveBeenLastCalledWith(expect.any(MockImage), 0, 0, 100, 80);
    expect(context.strokeRect).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "新增置中框" })).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: "標注結果" }));
    expect(context.strokeRect).toHaveBeenCalledWith(10, 10, 30, 30);
    expect(context.putImageData).toHaveBeenCalledTimes(1);
    expect(onChange).not.toHaveBeenCalled();
  });
});
