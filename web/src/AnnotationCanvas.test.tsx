import { api, type Recipe } from "./api";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { useState, type ComponentProps } from "react";
import { AnnotationCanvas } from "./AnnotationCanvas";
import { hitTest } from "./shapeGeometry";
import type { Annotation } from "./types";

const context = {
  createImageData: vi.fn((width, height) => ({ data: new Uint8ClampedArray(width * height * 4) })),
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

function mockCanvas() {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(context);
  Object.defineProperty(HTMLCanvasElement.prototype, "setPointerCapture", {
    value: vi.fn(),
    configurable: true,
  });
  vi.stubGlobal("Image", MockImage);
  vi.stubGlobal("PointerEvent", MockPointerEvent);
}

function setup(annotation: Annotation, onChange = vi.fn(), props: Partial<ComponentProps<typeof AnnotationCanvas>> = {}) {
  mockCanvas();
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
    configurable: true,
  });
}

async function studioCanvas() {
  const canvas = await screen.findByLabelText("圖片與標注框") as HTMLCanvasElement;
  canvasBounds(canvas);
  vi.spyOn(canvas.closest(".canvas-frame")!, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 124, 104));
  fireEvent(window, new Event("resize"));
  await waitFor(() => expect(canvas.parentElement).toHaveStyle({ width: "100px", height: "80px" }));
  expect(canvas).toHaveStyle({width: "100%", height:"100%"});
  return canvas;
}

function clickCanvas(canvas: HTMLCanvasElement, clientX: number, clientY: number, twice = false) {
  const position = { clientX, clientY };
  for (let detail = 1; detail <= (twice ? 2 : 1); detail++) {
    fireEvent.pointerDown(canvas, position);
    fireEvent.pointerUp(canvas, position);
    fireEvent.click(canvas, { ...position, detail });
  }
  if (twice) fireEvent.doubleClick(canvas, { ...position, detail: 2 });
}

describe("AnnotationCanvas", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const masks = [10, 40].map(x => ({
    label: "scratch", shape_type: "mask", points: [[x, 8], [x + 2, 10]], mask: "YmluYXJ5",
  }));

  function mockMaskImages() {
    vi.stubGlobal("createImageBitmap", vi.fn(async () => ({ width: 3, height: 3, close: vi.fn() })));
    const getImageData = context.getImageData;
    onTestFinished(() => { context.getImageData = getImageData; });
    context.getImageData = vi.fn(() => ({
      width: 3, height: 3, colorSpace: "srgb",
      data: Uint8ClampedArray.from([1,1,1, 1,0,1, 1,1,1].flatMap(v => [v,v,v,255])),
    } as ImageData));
    vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue("data:image/png;base64,cG5n");
  }

  it("AI-3a shows a read-only heatmap, adjusts opacity and releases it on hide",async()=>{
    const revoke=vi.fn();
    vi.stubGlobal("URL",{createObjectURL:()=>"blob:heat",revokeObjectURL:revoke});
    vi.spyOn(api,"predictionHeatmap").mockResolvedValue(new Blob());
    const changed=setup({shapes:[]},vi.fn(),{studio:true,heatmap:{manifest:"m",preview:"p"}});
    await studioCanvas();
    const layer=()=>document.querySelector("image[data-heatmap]");
    await waitFor(()=>expect(layer()).toHaveAttribute("href","blob:heat"));
    expect(layer()).toHaveAttribute("pointer-events","none");
    fireEvent.change(screen.getByLabelText("熱圖透明度"),{target:{value:"75"}});
    expect(layer()).toHaveAttribute("opacity","0.75");
    fireEvent.click(screen.getByLabelText("顯示熱圖（唯讀）"));
    expect(layer()).toBeNull();
    expect(revoke).toHaveBeenCalledWith("blob:heat");
    expect(changed).not.toHaveBeenCalled();
  });

  it("AI-3a previews a mask in image space outside editable objects",async()=>{
    mockMaskImages();
    const changed=setup({shapes:[]},vi.fn(),{studio:true,suggestionShapes:[masks[0]]});
    await studioCanvas();
    await waitFor(()=>expect(document.querySelector(".canvas-suggestions-layer .suggestion-mask")).toHaveAttribute("x","10"));
    expect(document.querySelector(".suggestion-mask")).toHaveAttribute("width","3");
    expect(document.querySelector(".canvas-mask")).toBeNull();
    expect(changed).not.toHaveBeenCalled();
  });

  it("MSK-02A selects a single foreground at 200% after pan, leaves holes untouched and preserves opacity-only edits", async () => {
    mockMaskImages();
    const changed = setup({ shapes: masks }, vi.fn(), { studio: true });
    const canvas = await studioCanvas();
    await waitFor(() => expect(document.querySelectorAll("image.canvas-mask")).toHaveLength(2));
    expect(document.querySelector(".canvas-outline-layer polyline")).toBeNull();
    vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue(new DOMRect(-10, -4, 200, 160));
    fireEvent.click(screen.getByRole("button", { name: /^選取$/ }));
    const first = screen.getByRole("button", { name: "選取第 1 個遮罩" });
    const second = screen.getByRole("button", { name: "選取第 2 個遮罩" });
    clickCanvas(canvas, 71, 13);
    expect(second).toHaveAttribute("aria-pressed", "true");
    expect(first).toHaveAttribute("aria-pressed", "false");
    fireEvent.change(screen.getByLabelText("遮罩透明度"), { target: { value: "25" } });
    expect(document.querySelector("image.canvas-mask")).toHaveAttribute("opacity", "0.25");
    fireEvent.change(screen.getByLabelText("遮罩筆徑"), { target: { value: "19" } });
    expect(screen.getByLabelText("遮罩筆徑")).toHaveValue("19");
    clickCanvas(canvas, 73, 15);
    expect(second).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(first);
    expect(first).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(screen.getByRole("button", { name: "原圖" }));
    expect(document.querySelector("image.canvas-mask")).toBeNull();
    expect(first).toBeDisabled();
    expect(changed).not.toHaveBeenCalled();
  });

  it.each([true, false])("MSK-02C shows but protects locked or read-only masks (locked %s)", async locked => {
    mockMaskImages();
    const changed = setup({ shapes: masks }, vi.fn(), {
      studio: true, lockedLabels: new Set(locked ? ["scratch"] : []), readOnly: !locked,
    });
    const canvas = await studioCanvas();
    await waitFor(() => expect(document.querySelectorAll("image.canvas-mask")).toHaveLength(2));
    const row = screen.getByRole("button", { name: "選取第 1 個遮罩" });
    expect(row).toBeDisabled();
    clickCanvas(canvas, 10, 8);
    expect(row).toHaveAttribute("aria-pressed", "false");
    expect(changed).not.toHaveBeenCalled();
  });

  function maskTool(name: string) {
    const menu = document.querySelector<HTMLDetailsElement>("details.mask-controls")!;
    if (!menu.open) fireEvent.click(menu.querySelector("summary")!);
    fireEvent.click(screen.getByRole("button", { name }));
  }

  it.each(["Escape", "lostpointercapture", "pointercancel", "blur"])("MSK-02B discards a draft on %s", async mode => {
    const activity = vi.fn();
    const changed = setup({ shapes: [] }, vi.fn(), { studio: true, onGestureChange: activity });
    const canvas = await studioCanvas();
    maskTool("新增遮罩");
    fireEvent.pointerDown(canvas, { clientX: 10, clientY: 12 });
    fireEvent.pointerMove(canvas, { clientX: 50, clientY: 12 });
    expect(activity).toHaveBeenLastCalledWith(true);
    if (mode === "Escape") fireEvent.keyDown(canvas, { key: "Escape" });
    if (mode === "lostpointercapture") fireEvent.lostPointerCapture(canvas);
    if (mode === "pointercancel") fireEvent.pointerCancel(canvas);
    if (mode === "blur") fireEvent.blur(canvas);
    fireEvent.pointerUp(canvas, { clientX: 50, clientY: 12 });
    expect(activity).toHaveBeenLastCalledWith(false);
    expect(changed).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "復原" })).toBeDisabled();
  });

  it("MSK-02B keeps the leave guard after encoding fails until the draft is cancelled", async () => {
    vi.stubGlobal("CompressionStream", undefined);
    const activity = vi.fn();
    const changed = setup({ shapes: [] }, vi.fn(), { studio: true, onGestureChange: activity });
    const canvas = await studioCanvas();
    maskTool("新增遮罩");
    clickCanvas(canvas, 12, 8);
    expect(await screen.findByRole("alert")).toHaveTextContent("未能編碼");
    expect(activity).toHaveBeenLastCalledWith(true);
    fireEvent.keyDown(canvas, { key: "Escape" });
    expect(activity).toHaveBeenLastCalledWith(false);
    expect(changed).not.toHaveBeenCalled();
  });

  it("MSK-02B commits once per stroke and only deletes an empty mask after confirmation", async () => {
    mockMaskImages();
    const changed = setup({ shapes: [] }, vi.fn(), { studio: true });
    const canvas = await studioCanvas();
    fireEvent.change(screen.getByLabelText("遮罩筆徑"), { target: { value: "1" } });
    maskTool("新增遮罩");
    fireEvent.pointerDown(canvas, { clientX: 10, clientY: 10 });
    fireEvent.pointerMove(canvas, { clientX: 20, clientY: 10 });
    fireEvent.pointerUp(canvas, { clientX: 40, clientY: 10 });
    fireEvent.lostPointerCapture(canvas);
    await waitFor(() => expect(changed).toHaveBeenCalledTimes(1));
    const first = changed.mock.lastCall![0].shapes[0];
    expect(first).toMatchObject({ shape_type: "mask", label: "scratch", points: [[10, 10], [40, 10]] });
    expect(first.mask).toMatch(/^iVBOR/);
    expect(first).not.toHaveProperty("mask_patch");
    maskTool("橡皮擦");
    clickCanvas(canvas, 40, 10);
    await waitFor(() => expect(changed).toHaveBeenCalledTimes(2));
    const erased = changed.mock.lastCall![0].shapes[0];
    expect(erased.points).toEqual([[10, 10], [39, 10]]);
    const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true);
    fireEvent.change(screen.getByLabelText("遮罩筆徑"), { target: { value: "100" } });
    clickCanvas(canvas, 20, 10);
    expect(confirm).toHaveBeenCalledOnce();
    expect(changed).toHaveBeenCalledTimes(2);
    clickCanvas(canvas, 20, 10);
    expect(changed.mock.lastCall![0].shapes).toEqual([]);
    for (const expected of [[erased], [first], []]) {
      fireEvent.click(screen.getByRole("button", { name: "復原" }));
      expect(changed.mock.lastCall![0].shapes).toEqual(expected);
    }
    for (const expected of [[first], [erased], []]) {
      fireEvent.click(screen.getByRole("button", { name: "重做" }));
      expect(changed.mock.lastCall![0].shapes).toEqual(expected);
    }
  });

  it("MSK-02A edits only the second same-label mask and keeps its ID and metadata", async () => {
    mockMaskImages();
    const changed = setup({ shapes: [masks[0], { ...masks[1], group_id: 9 }] }, vi.fn(), { studio: true });
    const canvas = await studioCanvas();
    const row = await screen.findByRole("button", { name: "選取第 2 個遮罩" });
    const id = row.closest("[data-shape-id]")!.getAttribute("data-shape-id");
    fireEvent.click(row);
    fireEvent.change(screen.getByLabelText("遮罩筆徑"), { target: { value: "1" } });
    maskTool("筆刷");
    vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue(new DOMRect(-10, -4, 200, 160));
    clickCanvas(canvas, 73, 15);
    await waitFor(() => expect(changed).toHaveBeenCalledTimes(1));
    const [a, b] = changed.mock.lastCall![0].shapes;
    expect(a).toBe(masks[0]);
    expect(b).toMatchObject({ ...masks[1], group_id: 9, mask: expect.stringMatching(/^iVBOR/) });
    expect(row.closest("[data-shape-id]")).toHaveAttribute("data-shape-id", id);
    expect(row).toHaveAttribute("aria-pressed", "true");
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

  it("edits the second matching rectangle in place and keeps its ID through layer and label changes", async () => {
    const a = { label: "scratch", shape_type: "rectangle", points: [[4, 5], [20, 24]] };
    const b = { label: "unknown", shape_type: "vendor_curve", points: [[1, 2], [2, 3]], data: { radius: 4 } };
    const c = { label: "scratch", shape_type: "rectangle", points: [[30, 0.7], [60, 3.9]], id: "vendor-id",
      score: 0.7, flags: { verified: true }, group_id: 0, custom: { lot: "42" } };
    const input = { shapes: [a, b, c], metadata: { camera: "left" } };
    const selection = vi.fn();
    const order = vi.fn();
    const changed = setup(input, vi.fn(), { studio: true, onSelectionChange: selection, onDocumentOrderChange: order });
    const canvas = await studioCanvas();
    const row = screen.getByRole("button", { name: "選取第 2 個框選" });
    fireEvent.click(row);
    const original = selection.mock.lastCall![0];
    fireEvent.keyDown(canvas, { key: "ArrowRight" });
    const moved = { ...c, points: [[31, 0.7], [61, 3.9]] };
    const result = changed.mock.lastCall![0];
    expect(JSON.parse(JSON.stringify(result))).toStrictEqual({ ...input, shapes: [a, b, moved] });
    expect(result.shapes[0]).toBe(a);
    expect(result.shapes[1]).toBe(b);
    const ids = order.mock.lastCall![0];
    expect(original).toStrictEqual({ id: ids[2], ids: new Set([ids[2]]), canHandoff: true });
    fireEvent.keyDown(canvas, { key: "[", metaKey: true });
    expect(changed.mock.lastCall![0].shapes).toStrictEqual([moved, b, a]);
    const reordered = selection.mock.lastCall![0];
    expect(reordered.id).toBe(original.id);
    expect(order.mock.lastCall![0]).toEqual([original.id, ids[1], ids[0]]);
    expect(screen.getByRole("button", { name: "選取第 1 個框選" })).toBe(row);
    expect(row).toHaveAttribute("aria-pressed", "true");
    fireEvent.keyDown(canvas, { key: "2" });
    expect(changed.mock.lastCall![0].shapes).toStrictEqual([{ ...moved, label: "dent" }, b, a]);
    fireEvent.click(screen.getByRole("button", { name: "刪除第 2 個框選" }));
    expect(changed.mock.lastCall![0].shapes).toStrictEqual([{ ...moved, label: "dent" }, b]);
    expect(selection.mock.lastCall![0].id).toBe(original.id);
    fireEvent.keyDown(canvas, { key: "Delete" });
    expect(changed.mock.lastCall![0].shapes).toStrictEqual([b]);
    expect(selection).toHaveBeenLastCalledWith(null);
  });

  it("keeps four-corner vertex order during a pointer move and appends new boxes after foreign shapes", async () => {
    const rect = { label: "dent", shape_type: "rectangle", points: [[40, 40], [40, 10], [10, 10], [10, 40]] };
    const foreign = { label: "unknown", shape_type: "legacy", points: [[3, 4]] };
    const changed = setup({ shapes: [rect, foreign] }, vi.fn(), { studio: true });
    const canvas = await studioCanvas();
    fireEvent.pointerDown(canvas, { pointerId: 1, clientX: 25, clientY: 25 });
    fireEvent.pointerMove(canvas, { pointerId: 1, clientX: 27, clientY: 29 });
    fireEvent.pointerUp(canvas, { pointerId: 1 });
    const moved = { ...rect, points: [[42, 44], [42, 14], [12, 14], [12, 44]] };
    expect(changed.mock.lastCall![0].shapes).toStrictEqual([moved, foreign]);
    fireEvent.click(screen.getByRole("button", { name: "新增置中框" }));
    expect(changed.mock.lastCall![0].shapes).toEqual([moved, foreign, expect.objectContaining({ shape_type: "rectangle" })]);
    fireEvent.keyDown(canvas, { key: "Delete" });
    expect(changed.mock.lastCall![0].shapes).toStrictEqual([moved, foreign]);
  });

  it("records a 30-move drag as one document snapshot and cancels the next drag without a history entry", async () => {
    const foreign = { label: "legacy", shape_type: "curve", points: [[1, 3]], custom: { radius: 2 } };
    const rect = { label: "dent", shape_type: "rectangle", points: [[10, 10], [40, 40]], group_id: 0 };
    const original = { metadata: { camera: "left" }, shapes: [foreign, rect] };
    const selection = vi.fn();
    const changed = setup(original, vi.fn(), { studio: true, onSelectionChange: selection });
    const canvas = await studioCanvas();
    const undo = screen.getByRole("button", { name: "復原" });
    const redo = screen.getByRole("button", { name: "重做" });
    fireEvent.pointerDown(canvas, { pointerId: 1, clientX: 25, clientY: 25 });
    const originalSelection = selection.mock.lastCall![0];
    for (let i = 1; i <= 30; i++) {
      fireEvent.pointerMove(canvas, { pointerId: 1, clientX: 25 + i, clientY: 25 });
    }
    expect(changed).not.toHaveBeenCalled();
    expect(undo).toBeDisabled();
    fireEvent.pointerUp(canvas, { pointerId: 1 });
    expect(changed).toHaveBeenCalledTimes(1);
    const moved = changed.mock.lastCall![0];
    expect(moved.shapes[1].points).toEqual([[40, 10], [70, 40]]);
    expect(moved.shapes[0]).toBe(foreign);
    expect(moved.metadata).toBe(original.metadata);
    fireEvent.click(undo);
    expect(changed.mock.lastCall![0]).toBe(original);
    expect(undo).toBeDisabled();
    fireEvent.click(redo);
    expect(changed.mock.lastCall![0]).toBe(moved);
    expect(redo).toBeDisabled();
    fireEvent.pointerDown(canvas, { pointerId: 2, clientX: 55, clientY: 25 });
    expect(selection.mock.lastCall![0]).toEqual(originalSelection);
    fireEvent.pointerMove(canvas, { pointerId: 2, clientX: 69, clientY: 33 });
    fireEvent.keyDown(canvas, { key: "Escape" });
    fireEvent.pointerUp(canvas, { pointerId: 2 });
    expect(changed).toHaveBeenCalledTimes(3);
    fireEvent.click(undo);
    expect(changed.mock.lastCall![0]).toBe(original);
    expect(undo).toBeDisabled();
    fireEvent.pointerDown(canvas, { pointerId: 3, clientX: 20, clientY: 20 });
    fireEvent.pointerMove(canvas, { pointerId: 3, clientX: 30, clientY: 30 });
    fireEvent.pointerCancel(canvas, { pointerId: 3 });
    expect(redo).toBeEnabled();
    expect(changed).toHaveBeenCalledTimes(4);
  });

  it("keeps just 50 snapshots and invalidates redo only on a new committed action", async () => {
    const rect = { label: "dent", shape_type: "rectangle", points: [[1, 3], [12, 18]] };
    const changed = setup({ shapes: [rect] });
    const canvas = await screen.findByLabelText("圖片與標注框");
    fireEvent.click(screen.getByRole("button", { name: "選取第 1 個框選" }));
    for (let i = 0; i < 51; i++) fireEvent.keyDown(canvas, { key: "ArrowRight" });
    expect(changed).toHaveBeenCalledTimes(51);
    for (let i = 0; i < 51; i++) fireEvent.keyDown(canvas, { key: "z", ctrlKey: true });
    expect(changed).toHaveBeenCalledTimes(101);
    expect(changed.mock.lastCall![0].shapes[0].points).toEqual([[2, 3], [13, 18]]);
    expect(screen.getByRole("button", { name: "復原" })).toBeDisabled();
    fireEvent.keyDown(canvas, { key: "z", metaKey: true, shiftKey: true });
    expect(changed.mock.lastCall![0].shapes[0].points).toEqual([[3, 3], [14, 18]]);
    expect(screen.getByRole("button", { name: "重做" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "新增置中框" }));
    expect(screen.getByRole("button", { name: "重做" })).toBeDisabled();
    fireEvent.keyDown(canvas, { key: "y", ctrlKey: true });
    expect(changed).toHaveBeenCalledTimes(103);
  });

  it.each(["different image", "external document"])("resets both history stacks on replacement (%s) but accepts its own updates", async (replacement) => {
    mockCanvas();
    const changed = vi.fn();
    const initial = { imageWidth: 100, imageHeight: 80, shapes: [] };
    const props = { itemKey: "image-1", imageUrl: "blob:test", annotation: initial, labels: ["dent"], onChange: changed };
    const { rerender } = render(<AnnotationCanvas {...props} />);
    const add = await screen.findByRole("button", { name: "新增置中框" });
    fireEvent.click(add);
    const first = changed.mock.lastCall![0];
    rerender(<AnnotationCanvas {...props} annotation={first} />);
    fireEvent.click(add);
    rerender(<AnnotationCanvas {...props} annotation={changed.mock.lastCall![0]} />);
    fireEvent.click(screen.getByRole("button", { name: "復原" }));
    rerender(<AnnotationCanvas {...props} annotation={changed.mock.lastCall![0]} readOnly={false} />);
    expect(screen.getByRole("button", { name: "復原" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "重做" })).toBeEnabled();
    const other = replacement === "different image"
      ? { ...props, itemKey: "image-2", imageUrl: "blob:other", annotation: first }
      : { ...props, annotation: { ...initial, imagePath: "changed.png" } };
    rerender(<AnnotationCanvas {...other} />);
    const canvas = await screen.findByLabelText("圖片與標注框");
    expect(screen.getByRole("button", { name: "復原" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "重做" })).toBeDisabled();
    fireEvent.keyDown(canvas, { key: "z", metaKey: true });
    fireEvent.keyDown(canvas, { key: "y", ctrlKey: true });
    expect(changed).toHaveBeenCalledTimes(3);
    expect(screen.queryAllByLabelText(/第 \d+ 個框選類別/)).toHaveLength(other.annotation.shapes.length);
  });

  it("reports draft activity only while a gesture is pending and discards it on image replacement", async () => {
    mockCanvas();
    const changed = vi.fn();
    const activity = vi.fn();
    const props = { itemKey: "image-1", imageUrl: "blob:test", annotation: { shapes: [] },
      labels: ["dent"], onChange: changed, onGestureChange: activity };
    const { rerender } = render(<AnnotationCanvas {...props} />);
    const canvas = await screen.findByLabelText("圖片與標注框") as HTMLCanvasElement;
    canvasBounds(canvas);
    function drag(pointerId: number) {
      fireEvent.pointerDown(canvas, { pointerId, clientX: 10, clientY: 10, shiftKey: true });
      fireEvent.pointerMove(canvas, { pointerId, clientX: 40, clientY: 50 });
    }
    drag(1);
    expect(activity.mock.calls).toEqual([[true]]);
    fireEvent.pointerUp(canvas, { pointerId: 1 });
    drag(2);
    fireEvent.pointerCancel(canvas, { pointerId: 2 });
    drag(3);
    rerender(<AnnotationCanvas {...props} itemKey="image-2" imageUrl="blob:other" />);
    const nextCanvas = await screen.findByLabelText("圖片與標注框");
    fireEvent.pointerUp(nextCanvas, { pointerId: 3 });
    expect(activity.mock.calls).toEqual([[true], [false], [true], [false], [true], [false]]);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(screen.queryByLabelText("第 1 個框選類別")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "復原" })).toBeDisabled();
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

  it("GEO-05A resizes and moves a circle at 200%, rejects out-of-bounds circumference",async()=>{
    const change=setup({shapes:[]},vi.fn(),{studio:true});
    const canvas=await studioCanvas();
    fireEvent.change(screen.getByLabelText("其他圖形"),{target:{value:"circle"}});
    clickCanvas(canvas,40,30);
    clickCanvas(canvas,80,30);
    expect(change).not.toHaveBeenCalled();
    clickCanvas(canvas,50,30);
    vi.spyOn(canvas,"getBoundingClientRect").mockReturnValue(new DOMRect(-10,-4,200,160));
    function drag(a:number,b:number,c:number,d:number) {
      fireEvent.pointerDown(canvas,{clientX:a,clientY:b});
      fireEvent.pointerMove(canvas,{clientX:c,clientY:d});
      fireEvent.pointerUp(canvas,{clientX:c,clientY:d});
    }
    drag(94,56,104,56);
    expect(change.mock.calls.at(-1)![0].shapes[0].points).toEqual([[40,30],[55,30]]);
    drag(70,56,80,66);
    expect(change.mock.calls.at(-1)![0].shapes[0].points).toEqual([[45,35],[60,35]]);
    expect(document.querySelector("[data-shape-id] circle:not([data-vertex-index])")).toHaveAttribute("r","15");
    drag(110,66,184,66);
    expect(change).toHaveBeenCalledTimes(3);
  });

  it("GEO-05A creates and moves a point, then edits a single line endpoint",async()=>{
    const change=setup({shapes:[]},vi.fn(),{studio:true});
    const canvas=await studioCanvas();
    const select=(value:string)=>fireEvent.change(screen.getByLabelText("其他圖形"),{target:{value}});
    const drag=(a:number,b:number,c:number,d:number)=>{
      fireEvent.pointerDown(canvas,{clientX:a,clientY:b});
      fireEvent.pointerMove(canvas,{clientX:c,clientY:d});
      fireEvent.pointerUp(canvas,{clientX:c,clientY:d});
    };
    select("point");
    clickCanvas(canvas,10,14);
    drag(10,14,20,23);
    expect(change.mock.calls.at(-1)![0].shapes[0]).toMatchObject({shape_type:"point",points:[[20,23]]});
    select("line");
    clickCanvas(canvas,30,35);
    clickCanvas(canvas,30,35);
    expect(change).toHaveBeenCalledTimes(2);
    clickCanvas(canvas,60,40);
    drag(60,40,75,51);
    expect(change.mock.calls.at(-1)![0].shapes[1]).toMatchObject({shape_type:"line",points:[[30,35],[75,51]]});
    expect(change).toHaveBeenCalledTimes(4);
    select("line");clickCanvas(canvas,1,1);
    fireEvent.keyDown(canvas,{key:"Escape"});
    expect(change).toHaveBeenCalledTimes(4);
  });

  it("GEO-02A previews a polygon above existing shapes and commits once on the first vertex", async () => {
    const existing = { label: "scratch", shape_type: "rectangle", points: [[0, 0], [60, 60]], vendor: { lot: 8 } };
    const input = { shapes: [existing], flags: { reviewed: false } };
    const activity = vi.fn();
    const selection = vi.fn();
    const changed = setup(input, vi.fn(), { studio: true, onGestureChange: activity, onSelectionChange: selection });
    const canvas = await studioCanvas();
    const overlay = canvas.parentElement!.querySelector(".canvas-outline-layer")!;
    const draft = () => overlay.querySelector(".canvas-polygon-draft");
    const list = screen.getByLabelText("標注物件清單");
    const undo = screen.getByRole("button", { name: "復原" });
    const redo = screen.getByRole("button", { name: "重做" });
    const tool = screen.getByRole("button", { name: "多邊形" });
    fireEvent.change(screen.getByLabelText("目前類別"), { target: { value: "dent" } });
    fireEvent.click(tool);
    expect(tool).toHaveAttribute("aria-pressed", "true");
    expect(canvas).toHaveFocus();
    vi.mocked(context.drawImage).mockClear();
    const click = (clientX: number, clientY: number) => {
      fireEvent.pointerDown(canvas, { clientX, clientY });
      fireEvent.pointerUp(canvas, { clientX, clientY });
    };
    const points = [[10, 10], [50, 10], [30, 50]];
    for (const [i, [x, y]] of points.entries()) {
      click(x, y);
      expect(draft()?.querySelectorAll("circle")).toHaveLength(i + 1);
      expect(draft()?.querySelector("polyline")).toHaveAttribute("points", points.slice(0, i + 1).join(" "));
      fireEvent.pointerMove(canvas, { clientX: 22, clientY: 32 });
      expect(draft()?.querySelector("path")).toHaveAttribute("d", `M${x} ${y} L22 32`);
      expect(within(list).getAllByRole("listitem")).toHaveLength(1);
      expect(changed).not.toHaveBeenCalled();
      expect(undo).toBeDisabled();
      expect(redo).toBeDisabled();
      expect(input.shapes).toEqual([existing]);
    }
    expect(activity.mock.calls).toEqual([[true]]);
    fireEvent.pointerLeave(canvas);
    expect(draft()?.querySelector("path")).not.toHaveAttribute("d");
    expect(draft()?.querySelectorAll("circle")).toHaveLength(3);
    click(10, 10);
    expect(activity.mock.calls).toEqual([[true], [false]]);
    expect(changed).toHaveBeenCalledTimes(1);
    const result = changed.mock.lastCall![0];
    expect(result.flags).toBe(input.flags);
    expect(result.shapes).toEqual([existing, expect.objectContaining({ label: "dent", shape_type: "polygon", points })]);
    expect(result.shapes[0]).toBe(existing);
    expect(draft()).toBeNull();
    expect(overlay.querySelectorAll("polygon")).toHaveLength(1);
    expect(overlay.querySelector("polygon")).toHaveAttribute("points", "10,10 50,10 30,50");
    expect(screen.getByRole("button", { name: "選取" })).toHaveAttribute("aria-pressed", "true");
    const id = within(list).getAllByRole("listitem")[1].dataset.shapeId;
    expect(selection.mock.lastCall![0]).toEqual({ id, ids: new Set([id]), canHandoff: true });
    expect(context.drawImage).not.toHaveBeenCalled();
    expect(context.stroke).not.toHaveBeenCalled();
    fireEvent.click(undo);
    expect(changed.mock.lastCall![0]).toBe(input);
    expect(undo).toBeDisabled();
    fireEvent.click(redo);
    expect(changed.mock.lastCall![0]).toBe(result);
    expect(within(list).getAllByRole("listitem")[1].dataset.shapeId).toBe(id);
    expect(changed).toHaveBeenCalledTimes(3);
  });

  it("GEO-02A closes within six CSS pixels after zoom and pan without rounding or adding a closing point", async () => {
    const changed = setup({ shapes: [] }, vi.fn(), { studio: true });
    const canvas = await studioCanvas();
    vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue(new DOMRect(-10, -10, 200, 160));
    fireEvent.click(screen.getByRole("button", { name: "多邊形" }));
    for (const [clientX, clientY] of [[10, 10], [10, 90], [90, 90], [17, 10]]) {
      fireEvent.pointerDown(canvas, { clientX, clientY });
      fireEvent.pointerUp(canvas, { clientX, clientY });
    }
    expect(changed).not.toHaveBeenCalled();
    const draft = canvas.parentElement!.querySelector(".canvas-polygon-draft")!;
    expect(draft.querySelectorAll("circle")).toHaveLength(4);
    fireEvent.pointerMove(canvas, { clientX: 16, clientY: 10 });
    expect(draft.querySelector("path")).toHaveAttribute("d", "M13.5 10 L10 10");
    fireEvent.pointerDown(canvas, { clientX: 16, clientY: 10 });
    fireEvent.pointerUp(canvas, { clientX: 16, clientY: 10 });
    expect(changed).toHaveBeenCalledTimes(1);
    expect(changed.mock.lastCall![0].shapes[0].points).toStrictEqual([[10, 10], [10, 50], [50, 50], [13.5, 10]]);
  });

  it("GEO-02A keeps an invalid outline out of history and lets the user discard it", async () => {
    const changed = setup({ shapes: [] }, vi.fn(), { studio: true });
    const canvas = await studioCanvas();
    const tool = screen.getByRole("button", { name: "多邊形" });
    fireEvent.click(screen.getByRole("button", { name: "原圖" }));
    expect(tool).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "標注結果" }));
    fireEvent.click(tool);
    fireEvent.pointerDown(canvas, { button: 2, clientX: 5, clientY: 5 });
    expect(canvas.parentElement!.querySelector(".canvas-polygon-draft")).toBeNull();
    for (const [clientX, clientY] of [[10, 10], [50, 50], [10, 50], [50, 10], [10, 10]]) {
      fireEvent.pointerDown(canvas, { clientX, clientY });
      fireEvent.pointerUp(canvas, { clientX, clientY });
    }
    expect(canvas.parentElement!.querySelectorAll(".canvas-polygon-draft circle")).toHaveLength(4);
    expect(screen.getByRole("button", { name: "新增置中框" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "取消草稿" }));
    expect(canvas.parentElement!.querySelector(".canvas-polygon-draft")).toBeNull();
    expect(screen.getByRole("button", { name: "復原" })).toBeDisabled();
    expect(changed).not.toHaveBeenCalled();
  });

  it("GEO-02A confirms only plain Enter on the canvas and preserves the class search and IME", async () => {
    const input = { shapes: [] };
    const changed = setup(input, vi.fn(), { studio: true });
    const canvas = await studioCanvas();
    fireEvent.click(screen.getByRole("button", { name: "多邊形" }));
    const points = [[10, 10], [50, 10], [30, 50]];
    for (const [clientX, clientY] of points) fireEvent.pointerDown(canvas, { clientX, clientY });
    expect(fireEvent.keyDown(canvas, { key: "Enter", shiftKey: true })).toBe(false);
    for (const modifier of [{ repeat: true }, { isComposing: true }, { keyCode: 229 }, { metaKey: true }, { ctrlKey: true }, { altKey: true }]) {
      fireEvent.keyDown(canvas, { key: "Enter", ...modifier });
    }
    const dialog = document.createElement("dialog");
    dialog.open = true;
    document.body.append(dialog);
    try {
      for (const key of ["Enter", "Escape"]) expect(fireEvent.keyDown(canvas, { key })).toBe(true);
    } finally {
      dialog.remove();
    }
    const search = screen.getByLabelText("搜尋框選類別");
    fireEvent.change(search, { target: { value: "dent" } });
    fireEvent.keyDown(search, { key: "Enter" });
    expect(screen.getByLabelText("目前類別")).toHaveValue("dent");
    expect(canvas).toHaveFocus();
    expect(changed).not.toHaveBeenCalled();
    expect(fireEvent.keyDown(canvas, { key: "Enter" })).toBe(false);
    expect(changed).toHaveBeenCalledTimes(1);
    const result = changed.mock.lastCall![0];
    expect(result.shapes).toEqual([expect.objectContaining({ label: "dent", shape_type: "polygon", points })]);
    expect(screen.getByRole("button", { name: "選取" })).toHaveAttribute("aria-pressed", "true");
    fireEvent.keyDown(canvas, { key: "z", ctrlKey: true });
    expect(changed.mock.lastCall![0]).toBe(input);
    fireEvent.keyDown(canvas, { key: "z", metaKey: true, shiftKey: true });
    expect(changed.mock.lastCall![0]).toBe(result);
  });

  it.each([
    { points: [[10, 10], [50, 10]], reason: "至少需要三個頂點" },
    { points: [[10, 10], [50, 10], [30, 50], [50, 10]], reason: "不可重複" },
    { points: [[10, 10], [30, 30], [50, 50]], reason: "共線" },
    { points: [[10, 10], [50, 50], [10, 50], [50, 10]], reason: "自交" },
  ])("GEO-02B keeps the draft on $reason and cancels it without changing history", async ({ points, reason }) => {
    const activity = vi.fn();
    const changed = setup({ shapes: [] }, vi.fn(), { studio: true, onGestureChange: activity });
    const canvas = await studioCanvas();
    fireEvent.click(screen.getByRole("button", { name: "多邊形" }));
    for (const [clientX, clientY] of points) fireEvent.pointerDown(canvas, { clientX, clientY });
    fireEvent.keyDown(canvas, { key: "Enter" });
    expect(screen.getByRole("alert")).toHaveTextContent(reason);
    const vertices = () => canvas.parentElement!.querySelectorAll(".canvas-polygon-draft circle");
    expect(vertices()).toHaveLength(points.length);
    fireEvent.keyDown(canvas, { key: "Escape", isComposing: true });
    fireEvent.keyDown(canvas, { key: "Escape", repeat: true });
    fireEvent.keyDown(screen.getByLabelText("搜尋框選類別"), { key: "Escape" });
    expect(activity.mock.calls).toEqual([[true]]);
    expect(vertices()).toHaveLength(points.length);
    expect(fireEvent.keyDown(canvas, { key: "Escape" })).toBe(false);
    expect(vertices()).toHaveLength(0);
    expect(activity.mock.calls).toEqual([[true], [false]]);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("button", { name: "復原" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "重做" })).toBeDisabled();
    expect(changed).not.toHaveBeenCalled();
  });

  it("GEO-02B lets the user correct a premature click and cancels a pan before the draft", async () => {
    const changed = setup({ shapes: [] }, vi.fn(), { studio: true });
    const canvas = await studioCanvas();
    fireEvent.click(screen.getByRole("button", { name: "多邊形" }));
    for (const [clientX, clientY] of [[10, 10], [50, 10], [10, 10]]) fireEvent.pointerDown(canvas, { clientX, clientY });
    expect(screen.getByRole("alert")).toHaveTextContent("至少需要三個頂點");
    fireEvent.pointerDown(canvas, { clientX: 30, clientY: 50 });
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.pointerDown(canvas, { button: 1, pointerId: 2, clientX: 25, clientY: 25 });
    fireEvent.keyDown(canvas, { key: "Enter" });
    fireEvent.keyDown(canvas, { key: "Escape" });
    expect(changed).not.toHaveBeenCalled();
    expect(canvas.parentElement!.querySelectorAll(".canvas-polygon-draft circle")).toHaveLength(3);
    fireEvent.keyDown(canvas, { key: "Enter" });
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it("GEO-02A does not expose polygon drawing in a read-only studio", async () => {
    const changed = setup({ shapes: [] }, vi.fn(), { studio: true, readOnly: true });
    const canvas = await studioCanvas();
    expect(screen.getByRole("button", { name: "多邊形" })).toBeDisabled();
    fireEvent.pointerDown(canvas, { clientX: 10, clientY: 10 });
    expect(canvas.parentElement!.querySelector(".canvas-polygon-draft")).toBeNull();
    expect(changed).not.toHaveBeenCalled();
  });

  it("GEO-03A previews a vertex drag, commits once on release, then deletes and restores the moved point", async () => {
    const triangle = { label: "dent", shape_type: "polygon", points: [[10, 10], [70, 10], [40, 60]], score: 0.61 };
    const activity = vi.fn();
    const changed = setup({ shapes: [triangle] }, vi.fn(), { studio: true, onGestureChange: activity });
    const canvas = await studioCanvas();
    const overlay = canvas.parentElement!.querySelector(".canvas-outline-layer")!;
    clickCanvas(canvas, 40, 10, true);
    expect(changed).toHaveBeenCalledTimes(1);
    const inserted = changed.mock.lastCall![0];
    expect(inserted.shapes[0].points).toHaveLength(4);
    activity.mockClear();
    vi.mocked(context.drawImage).mockClear();
    // Grab slightly off centre. Preserve that offset through the entire drag.
    fireEvent.pointerDown(canvas, { pointerId: 2, clientX: 42, clientY: 12 });
    for (let i = 1; i <= 30; i++) {
      fireEvent.pointerMove(canvas, { pointerId: 2, clientX: 42 + i / 4, clientY: 12 + i / 2 });
    }
    expect(overlay.querySelectorAll("polygon")).toHaveLength(1);
    expect(overlay.querySelector("polygon")).toHaveAttribute("points", "10,10 47.5,25 70,10 40,60");
    expect(overlay.querySelector("[data-vertex-active=true]")).toHaveAttribute("cx", "47.5");
    expect(activity.mock.calls).toEqual([[true]]);
    expect(fireEvent.keyDown(canvas, { key: "Enter", shiftKey: true })).toBe(false);
    fireEvent.pointerMove(canvas, { pointerId: 3, clientX: 90, clientY: 70 });
    fireEvent.pointerUp(canvas, { pointerId: 3, clientX: 90, clientY: 70 });
    expect(changed).toHaveBeenCalledTimes(1);
    expect(inserted.shapes[0].points[1]).toEqual([40, 10]);
    fireEvent.pointerUp(canvas, { pointerId: 2, clientX: 50, clientY: 28 });
    expect(activity.mock.calls).toEqual([[true], [false]]);
    expect(changed).toHaveBeenCalledTimes(2);
    const moved = changed.mock.lastCall![0];
    expect(moved.shapes).toEqual([{ ...triangle, points: [[10, 10], [48, 26], [70, 10], [40, 60]] }]);
    expect(context.drawImage).not.toHaveBeenCalled();
    fireEvent.keyDown(canvas, { key: "z", ctrlKey: true });
    expect(changed.mock.lastCall![0]).toBe(inserted);
    fireEvent.keyDown(canvas, { key: "z", ctrlKey: true, shiftKey: true });
    expect(changed.mock.lastCall![0]).toBe(moved);
    clickCanvas(canvas, 48, 26);
    fireEvent.keyDown(canvas, { key: "Delete" });
    expect(changed.mock.lastCall![0].shapes).toEqual([triangle]);
    clickCanvas(canvas, 10, 10);
    fireEvent.keyDown(canvas, { key: "Delete" });
    expect(screen.getByRole("alert")).toHaveTextContent("至少需要三個頂點");
    expect(changed).toHaveBeenCalledTimes(5);
    fireEvent.keyDown(canvas, { key: "z", ctrlKey: true });
    expect(changed.mock.lastCall![0]).toBe(moved);
  });

  it.each([true, false])("GEO-03A keeps the selected polygon over a box on a repeated drag, vertex=%s", async (vertex) => {
    const box = { label: "scratch", shape_type: "rectangle", points: [[0, 0], [90, 75]] };
    const polygon = { label: "dent", shape_type: "polygon", points: [[10, 10], [70, 10], [40, 60]] };
    const changed = setup({ shapes: [box, polygon] }, vi.fn(), { studio: true });
    const canvas = await studioCanvas();
    const [clientX, clientY] = vertex ? [10, 10] : [40, 30];
    clickCanvas(canvas, clientX, clientY);
    fireEvent.pointerDown(canvas, { clientX, clientY });
    const end = { clientX: clientX + 5, clientY };
    fireEvent.pointerMove(canvas, end);
    fireEvent.pointerUp(canvas, end);
    expect(changed).toHaveBeenCalledTimes(1);
    const result = changed.mock.lastCall![0];
    expect(result.shapes[0]).toBe(box);
    expect(result.shapes[1].points).toEqual(vertex
      ? [[15, 10], [70, 10], [40, 60]] : [[15, 10], [75, 10], [45, 60]]);
    clickCanvas(canvas, end.clientX, end.clientY);
    clickCanvas(canvas, end.clientX, end.clientY);
    expect(screen.getByRole("button", { name: "選取第 1 個框選" })).toHaveAttribute("aria-pressed", "true");
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it("GEO-03A translates a closed import by five original pixels with zoom and pan, preserving other layers and ID", async () => {
    const a = { label: "dent", shape_type: "rectangle", points: [[1, 1], [4, 4]] };
    const b = { label: "dent", shape_type: "polygon", points: [[20.25, 12], [60, 12], [60, 50], [20, 50], [20.25, 12]],
      score: 0.5, flags: { custom: true }, vendor: { lot: 3 } };
    const c = { label: "legacy", shape_type: "curve", points: [[30, 30]] };
    const d = { ...a, points: [[80, 60], [90, 60], [90, 70], [80, 70]] };
    const input = { shapes: [a, b, c, d], flags: { batch: true } };
    const selection = vi.fn();
    const changed = setup(input, vi.fn(), { studio: true, onSelectionChange: selection });
    const canvas = await studioCanvas();
    vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue(new DOMRect(-20, -16, 200, 160));
    const poly = canvas.parentElement!.querySelector("polygon");
    fireEvent.pointerDown(canvas, { clientX: 60, clientY: 44 });
    const id = selection.mock.lastCall![0].id;
    fireEvent.pointerMove(canvas, { clientX: 76, clientY: 48 });
    fireEvent.pointerMove(canvas, { clientX: 70, clientY: 44 });
    expect(poly).toHaveAttribute("points", "25.25,12 65,12 65,50 25,50");
    expect(canvas.parentElement!.querySelector("[data-vertex-index='0']")).toHaveAttribute("cx", "25.25");
    expect(changed).not.toHaveBeenCalled();
    fireEvent.pointerUp(canvas, { clientX: 70, clientY: 44 });
    expect(changed).toHaveBeenCalledTimes(1);
    const result = changed.mock.lastCall![0];
    expect(result.shapes[1]).toEqual({ ...b, points: [[25.25, 12], [65, 12], [65, 50], [25, 50]] });
    for (const index of [0, 2, 3]) expect(result.shapes[index]).toBe(input.shapes[index]);
    expect(result.flags).toBe(input.flags);
    expect(selection.mock.lastCall![0].id).toBe(id);
    expect(b.points).toHaveLength(5);
    fireEvent.keyDown(canvas, { key: "z", metaKey: true });
    expect(changed.mock.lastCall![0]).toBe(input);
    expect(screen.getByRole("button", { name: "復原" })).toBeDisabled();
    fireEvent.keyDown(canvas, { key: "z", metaKey: true, shiftKey: true });
    expect(changed.mock.lastCall![0]).toBe(result);
  });

  it.each([
    { mode: "out-of-bounds vertex", start: [10, 10], end: [-1, 10], reason: "超出影像範圍" },
    { mode: "out-of-bounds object", start: [40, 35], end: [71, 35], reason: "超出影像範圍" },
    { mode: "crossing", start: [10, 10], end: [90, 40], reason: "自交" },
    { mode: "coincident endpoints", start: [10, 10], end: [10, 60], reason: "不可重複" },
    { mode: "Escape", start: [40, 35], end: [45, 38] },
    { mode: "pointercancel", start: [10, 10], end: [23, 20] },
    { mode: "lostpointercapture", start: [40, 35], end: [45, 38] },
    { mode: "blur", start: [10, 10], end: [23, 20] },
    { mode: "back to start", start: [40, 35], end: [40, 35] },
  ])("GEO-03B rolls back a polygon drag on $mode and preserves the redo stack", async ({ mode, start, end, reason }) => {
    const poly = { label: "dent", shape_type: "polygon", points: [[10, 10], [70, 10], [70, 60], [10, 60]] };
    const activity = vi.fn();
    const changed = setup({ shapes: [poly] }, vi.fn(), { studio: true, onGestureChange: activity });
    const canvas = await studioCanvas();
    const overlay = canvas.parentElement!.querySelector(".canvas-outline-layer")!;
    fireEvent.click(screen.getByRole("button", { name: "新增置中框" }));
    const future = changed.mock.lastCall![0];
    fireEvent.keyDown(canvas, { key: "z", ctrlKey: true });
    clickCanvas(canvas, 70, 60);
    activity.mockClear();
    fireEvent.pointerDown(canvas, { clientX: start[0], clientY: start[1] });
    fireEvent.pointerMove(canvas, { clientX: start[0] + 3, clientY: start[1] + 2 });
    expect(overlay.querySelector("polygon")).not.toHaveAttribute("points", poly.points.join(" "));
    if (mode === "Escape") fireEvent.keyDown(canvas, { key: "Escape" });
    if (mode === "pointercancel") fireEvent.pointerCancel(canvas);
    if (mode === "lostpointercapture") fireEvent.lostPointerCapture(canvas);
    if (mode === "blur") fireEvent.blur(canvas);
    fireEvent.pointerUp(canvas, { clientX: end[0], clientY: end[1] });
    expect(overlay.querySelector("polygon")).toHaveAttribute("points", "10,10 70,10 70,60 10,60");
    if (reason) expect(screen.getByRole("alert")).toHaveTextContent(reason);
    else expect(screen.queryByRole("alert")).toBeNull();
    if (mode !== "back to start") expect(overlay.querySelector("[data-vertex-active=true]")).toHaveAttribute("data-vertex-index", "2");
    expect(activity.mock.calls).toEqual([[true], [false]]);
    expect(changed).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("button", { name: "復原" })).toBeDisabled();
    fireEvent.keyDown(canvas, { key: "z", ctrlKey: true, shiftKey: true });
    expect(changed.mock.lastCall![0]).toBe(future);
  });

  it("GEO-03A inserts once at the midpoint, removes only the chosen vertex and guards the last three", async () => {
    const triangle = { label: "dent", shape_type: "polygon", points: [[10, 10], [50, 10], [30, 50]], score: 0.49 };
    const changed = setup({ shapes: [triangle] }, vi.fn(), { studio: true });
    const canvas = await studioCanvas();
    const overlay = canvas.parentElement!.querySelector(".canvas-outline-layer")!;
    const handles = () => overlay.querySelectorAll("[data-vertex-index]");
    const selected = () => overlay.querySelectorAll("[data-vertex-active=true]");
    clickCanvas(canvas, 30, 10, true);
    expect(changed).toHaveBeenCalledTimes(1);
    const four = changed.mock.lastCall![0];
    expect(four.shapes).toEqual([{ ...triangle, points: [[10, 10], [30, 10], [50, 10], [30, 50]] }]);
    expect(handles()).toHaveLength(4);
    expect(selected()).toHaveLength(1);
    expect(selected()[0]).toBe(handles()[1]);
    clickCanvas(canvas, 50, 10);
    expect(selected()[0]).toBe(handles()[2]);
    clickCanvas(canvas, 30, 10);
    expect(selected()).toHaveLength(1);
    expect(selected()[0]).toBe(handles()[1]);
    fireEvent.keyDown(canvas, { key: "Delete" });
    expect(changed.mock.lastCall![0].shapes).toEqual([triangle]);
    expect(handles()).toHaveLength(3);
    clickCanvas(canvas, 10, 10);
    fireEvent.keyDown(canvas, { key: "Delete" });
    fireEvent.keyDown(canvas, { key: "Backspace" });
    expect(screen.getByRole("alert")).toHaveTextContent("至少需要三個頂點");
    expect(changed).toHaveBeenCalledTimes(2);
    expect(handles()).toHaveLength(3);
    expect(selected()[0]).toBe(handles()[0]);
    fireEvent.keyDown(canvas, { key: "z", ctrlKey: true });
    expect(changed.mock.lastCall![0]).toBe(four);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(overlay.querySelector("polygon")).toHaveAttribute("points", "10,10 30,10 50,10 30,50");
  });

  it("GEO-03A projects a zoomed closing-edge click and keeps the first polygon above an overlapping box", async () => {
    const box = { label: "scratch", shape_type: "rectangle", points: [[0, 0], [90, 79]] };
    const polygon = { label: "dent", shape_type: "polygon", points: [[10, 10], [70, 10], [70, 70], [10, 10]], custom: { source: "vendor" } };
    const input = { shapes: [box, polygon] };
    const changed = setup(input, vi.fn(), { studio: true });
    const canvas = await studioCanvas();
    vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue(new DOMRect(-20, -30, 200, 160));
    const row = screen.getByRole("button", { name: "選取第 2 個多邊形" });
    const id = row.closest("[data-shape-id]")!.getAttribute("data-shape-id");
    // (31.5, 34) projects onto the diagonal at (32.75, 32.75).
    clickCanvas(canvas, 43, 38, true);
    expect(changed).toHaveBeenCalledTimes(1);
    const result = changed.mock.lastCall![0];
    expect(result.shapes[0]).toBe(box);
    expect(result.shapes[1]).toEqual({ ...polygon, points: [[10, 10], [70, 10], [70, 70], [32.75, 32.75]] });
    expect(row).toHaveAttribute("aria-pressed", "true");
    expect(canvas.parentElement!.querySelector("[data-selected=true]")).toHaveAttribute("data-shape-id", id);
    expect(canvas.parentElement!.querySelectorAll("[data-vertex-index]")).toHaveLength(4);
    fireEvent.keyDown(canvas, { key: "z", metaKey: true });
    expect(changed.mock.lastCall![0]).toBe(input);
    expect(polygon.points[3]).toEqual([10, 10]);
  });

  it("GEO-03A excludes vertex and interior double clicks and refuses a degenerate deletion", async () => {
    const polygon = { label: "dent", shape_type: "polygon", points: [[10, 10], [40, 10], [70, 10], [40, 70]] };
    const changed = setup({ shapes: [polygon] }, vi.fn(), { studio: true });
    const canvas = await studioCanvas();
    clickCanvas(canvas, 40, 30, true);
    clickCanvas(canvas, 40, 16, true);
    expect(canvas.parentElement!.querySelector("[data-vertex-active=true]")).toHaveAttribute("data-vertex-index", "1");
    clickCanvas(canvas, 40, 70);
    fireEvent.keyDown(canvas, { key: "Delete" });
    expect(screen.getByRole("alert")).toHaveTextContent("共線");
    expect(screen.getByRole("button", { name: "復原" })).toBeDisabled();
    expect(changed).not.toHaveBeenCalled();
    fireEvent.keyDown(canvas, { key: "Escape" });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(canvas.parentElement!.querySelector("[data-vertex-active=true]")).toBeNull();
    expect(screen.getByRole("button", { name: "選取第 1 個多邊形" })).toHaveAttribute("aria-pressed", "true");
  });

  it("GEO-03C removes only the selected whole polygon and restores its metadata, order and ID", async () => {
    const a = { label: "dent", shape_type: "rectangle", points: [[1, 1], [6, 6]] };
    const b = { label: "dent", shape_type: "polygon", points: [[10, 10], [70, 10], [40, 60]],
      flags: { difficult: true }, group_id: 8, score: 0.5, vendor: { trace: [1, 2] } };
    const c = { label: "vendor", shape_type: "custom", points: [[40, 30], [60, 60]] };
    const d = { ...b, points: [[80, 10], [98, 10], [90, 70]] };
    const input = { shapes: [a, b, c, d], flags: { batch: true } };
    const changed = setup(input, vi.fn(), { studio: true });
    const canvas = await studioCanvas();
    const ids = () => Array.from(screen.getByLabelText("標注物件清單").querySelectorAll("[data-shape-id]"), (el) => el.getAttribute("data-shape-id"));
    const original = ids();
    clickCanvas(canvas, 80, 10);
    expect(canvas.parentElement!.querySelector("[data-vertex-active=true]")).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "選取第 2 個多邊形" }));
    expect(canvas).toHaveFocus();
    expect(canvas.parentElement!.querySelector("[data-vertex-active=true]")).toBeNull();
    fireEvent.keyDown(canvas, { key: "Delete" });
    expect(changed).toHaveBeenCalledTimes(1);
    expect(changed.mock.lastCall![0]).toEqual({ ...input, shapes: [a, c, d] });
    expect(ids()).toEqual([original[0], original[2], original[3]]);
    fireEvent.keyDown(canvas, { key: "z", ctrlKey: true });
    expect(changed.mock.lastCall![0]).toBe(input);
    expect(ids()).toEqual(original);
    clickCanvas(canvas, 40, 30);
    fireEvent.keyDown(canvas, { key: "Delete" });
    expect(changed.mock.lastCall![0].shapes).toEqual([a, c, d]);
  });

  it("GEO-03A leaves a read-only polygon and masked imports untouched", async () => {
    const polygon = { label: "dent", shape_type: "polygon", points: [[10, 10], [70, 10], [40, 60]] };
    const changed = setup({ shapes: [polygon, { ...polygon, mask: "protected" }] }, vi.fn(), { studio: true, readOnly: true });
    const canvas = await studioCanvas();
    fireEvent.click(screen.getByRole("button", { name: "選取第 1 個多邊形" }));
    clickCanvas(canvas, 40, 10, true);
    fireEvent.keyDown(canvas, { key: "Delete" });
    expect(canvas.parentElement!.querySelectorAll("[data-vertex-index]")).toHaveLength(0);
    expect(screen.queryByRole("button", { name: "選取第 2 個多邊形" })).toBeNull();
    expect(changed).not.toHaveBeenCalled();
  });

  it("BAT-02A prunes locked, hidden and solo-excluded selections without hiding locked outlines or restoring stale IDs", async () => {
    mockCanvas();
    const changed = vi.fn();
    const annotation = { shapes: [
      { label: "scratch", shape_type: "rectangle", points: [[10, 10], [40, 40]] },
      { label: "dent", shape_type: "polygon", points: [[50, 10], [90, 10], [70, 50]] },
    ] };
    function Workspace() {
      const [locks, setLocks] = useState<ReadonlySet<string>>(new Set());
      return <AnnotationCanvas studio itemKey="one" imageUrl="blob:test" annotation={annotation}
        labels={["scratch", "dent"]} lockedLabels={locks} onLockedLabelsChange={setLocks} onChange={changed} />;
    }
    render(<Workspace />);
    const canvas = await studioCanvas();
    const a = screen.getByLabelText("勾選第 1 個物件");
    const b = screen.getByLabelText("勾選第 2 個物件");
    const count = screen.getByLabelText("已選物件數量");
    const outlines = () => canvas.parentElement!.querySelectorAll(".canvas-outline-layer [data-shape-id]");
    fireEvent.click(a);
    fireEvent.click(b);
    expect(count).toHaveTextContent("已選 2 / 2");
    fireEvent.click(screen.getByText("類別顯示"));
    fireEvent.click(screen.getByLabelText("鎖定「scratch」"));
    expect(count).toHaveTextContent("已選 1 / 2");
    expect(a).toBeDisabled();
    expect(a).not.toBeChecked();
    expect(b).toBeChecked();
    expect(outlines()).toHaveLength(2);
    expect(a.closest('[role="listitem"]')).toHaveTextContent("已鎖定");
    const solo = screen.getByLabelText("只顯示「scratch」");
    fireEvent.click(solo);
    expect(outlines()).toHaveLength(1);
    expect(count).toHaveTextContent("已選 0 / 2");
    fireEvent.click(solo);
    expect(outlines()).toHaveLength(2);
    fireEvent.keyDown(canvas, { key: "v" });
    clickCanvas(canvas, 20, 20);
    expect(count).toHaveTextContent("已選 0 / 2");
    fireEvent.keyDown(canvas, { key: "]" });
    expect(b).toBeChecked();
    const show = screen.getByLabelText("顯示「dent」");
    fireEvent.click(show);
    fireEvent.click(show);
    expect(b).not.toBeChecked();
    fireEvent.click(screen.getByLabelText("鎖定「dent」"));
    expect(b).toBeDisabled();
    fireEvent.click(screen.getByLabelText("解鎖「scratch」"));
    expect(a).toBeEnabled();
    expect(b).toBeDisabled();
    expect(count).toHaveTextContent("已選 0 / 2");
    fireEvent.click(screen.getByRole("button", { name: "原圖" }));
    expect(screen.getByLabelText("解鎖「dent」")).toBeDisabled();
    expect(changed).not.toHaveBeenCalled();
  });

  describe("BAT-03B moving mixed selections", () => {
    const a = { label: "scratch", shape_type: "rectangle", points: [[4, 6], [31, 40]], score: .78 };
    const b = { label: "dent", shape_type: "polygon", points: [[55, 45], [95, 50], [68, 77]], group_id: 7 };
    const c = { ...a, points: [[10, 55], [35, 75]] };
    const original = { shapes: [a, c, b], flags: { inspected: true } };
    const button = (name: string) => screen.getByRole("button", { name });
    const start = { clientX: 15, clientY: 20 };
    const end = { clientX: 27, clientY: 20 };
    const select = () => {
      fireEvent.click(screen.getByLabelText("勾選第 1 個物件"));
      fireEvent.click(screen.getByLabelText("勾選第 3 個物件"));
    };
    function expectGroup(canvas: HTMLCanvasElement, dx: number, dy = 0) {
      const overlay = canvas.parentElement!.querySelector(".canvas-outline-layer")!;
      expect(screen.getByLabelText("已選物件數量")).toHaveTextContent("已選 2 / 3");
      expect(overlay.querySelector("rect[data-selected=true]")).toHaveAttribute("x", String(4 + dx));
      expect(overlay.querySelector("rect[data-selected=true]")).toHaveAttribute("y", String(6 + dy));
      expect(overlay.querySelector("g[data-selected=true] polygon")).toHaveAttribute("points",
        b.points.map(([x, y]) => [x + dx, y + dy]).join(" "));
      expect(overlay.querySelector("[data-handle], [data-vertex-index]")).toBeNull();
    }

    it.each([start, { clientX: 55, clientY: 45 }])("previews from the starting document, then commits once from $clientX", async point => {
      const activity = vi.fn();
      const changed = setup(original, vi.fn(), { studio: true, onGestureChange: activity });
      const canvas = await studioCanvas();
      select();
      fireEvent.pointerDown(canvas, point);
      for (const dx of [1, 5, 12, 3]) {
        fireEvent.pointerMove(canvas, { ...point, clientX: point.clientX + dx });
        expectGroup(canvas, Math.min(dx, 5));
      }
      expect(changed).not.toHaveBeenCalled();
      expect(button("復原")).toBeDisabled();
      fireEvent.pointerUp(canvas, { ...point, clientX: point.clientX + 12 });
      expectGroup(canvas, 5);
      expect(activity.mock.calls).toEqual([[true], [false]]);
      expect(changed).toHaveBeenCalledExactlyOnceWith({ ...original, shapes: [
        { ...a, points: [[9, 6], [36, 40]] }, c, { ...b, points: [[60, 45], [100, 50], [73, 77]] },
      ] });
      const moved = changed.mock.lastCall![0];
      expect(moved.shapes[1]).toBe(c);
      fireEvent.click(button("復原"));
      expect(changed.mock.lastCall![0]).toBe(original);
      expect(button("復原")).toBeDisabled();
      fireEvent.click(button("重做"));
      expect(changed.mock.lastCall![0]).toBe(moved);
    });

    it.each(["Escape", "pointercancel", "lostpointercapture", "blur", "return"])("restores the group and redo on %s", async mode => {
      const activity = vi.fn();
      const changed = setup(original, vi.fn(), { studio: true, onGestureChange: activity });
      const canvas = await studioCanvas();
      fireEvent.click(button("新增置中框"));
      const future = changed.mock.lastCall![0];
      fireEvent.click(button("復原"));
      select();
      fireEvent.pointerDown(canvas, start);
      fireEvent.pointerMove(canvas, end);
      expectGroup(canvas, 5);
      if (mode === "Escape") fireEvent.keyDown(canvas, { key: "Escape" });
      if (mode === "pointercancel") fireEvent.pointerCancel(canvas);
      if (mode === "lostpointercapture") fireEvent.lostPointerCapture(canvas);
      if (mode === "blur") fireEvent.blur(canvas);
      fireEvent.pointerUp(canvas, mode === "return" ? start : end);
      expectGroup(canvas, 0);
      expect(changed).toHaveBeenCalledTimes(2);
      expect(activity.mock.calls).toEqual([[true], [false]]);
      expect(button("復原")).toBeDisabled();
      fireEvent.click(button("重做"));
      expect(changed.mock.lastCall![0]).toBe(future);
    });

    it("keeps a simple click as single selection and ignores an unrelated pointer during capture", async () => {
      const changed = setup(original, vi.fn(), { studio: true });
      const canvas = await studioCanvas();
      select();
      fireEvent.pointerDown(canvas, { ...start, pointerId: 1 });
      fireEvent.pointerMove(canvas, { ...end, pointerId: 2 });
      fireEvent.pointerUp(canvas, { ...end, pointerId: 2 });
      expectGroup(canvas, 0);
      fireEvent.pointerUp(canvas, { ...start, pointerId: 1 });
      expect(screen.getByLabelText("已選物件數量")).toHaveTextContent("已選 1 / 3");
      expect(screen.getByLabelText("勾選第 1 個物件")).toBeChecked();
      expect(screen.getByLabelText("勾選第 3 個物件")).not.toBeChecked();
      expect(changed).not.toHaveBeenCalled();
    });

    it.each(["lock", "replacement", "readOnly"])("drops an in-flight preview after %s", async mode => {
      mockCanvas();
      const props = { itemKey: "same", imageUrl: "blob:test", studio: true, annotation: original,
        labels: ["scratch", "dent"], onChange: vi.fn(), onGestureChange: vi.fn() };
      const { rerender } = render(<AnnotationCanvas {...props} />);
      const canvas = await studioCanvas();
      select();
      fireEvent.pointerDown(canvas, start);
      fireEvent.pointerMove(canvas, end);
      expectGroup(canvas, 5);
      rerender(<AnnotationCanvas {...props} readOnly={mode === "readOnly"}
        lockedLabels={mode === "lock" ? new Set(["dent"]) : undefined}
        annotation={mode === "replacement" ? { shapes: [a] } : original} />);
      expect(props.onGestureChange.mock.calls).toEqual([[true], [false]]);
      fireEvent.pointerUp(canvas, end);
      expect(props.onChange).not.toHaveBeenCalled();
      expect(button("復原")).toBeDisabled();
      expect(canvas.parentElement!.querySelector("rect.canvas-box")).toHaveAttribute("x", "4");
      if (mode === "lock") expect(screen.getByLabelText("已選物件數量")).toHaveTextContent("已選 1 / 3");
      if (mode === "replacement") expect(screen.getByLabelText("已選物件數量")).toHaveTextContent("已選 0 / 1");
    });

    it("moves by 1 or Shift+10 without resizing or adding an entry at the edge", async () => {
      const changed = setup(original, vi.fn(), { studio: true });
      const canvas = await studioCanvas();
      select();
      fireEvent.keyDown(canvas, { key: "ArrowDown" });
      expectGroup(canvas, 0, 1);
      fireEvent.keyDown(canvas, { key: "ArrowRight", shiftKey: true });
      expectGroup(canvas, 5, 1);
      fireEvent.keyDown(canvas, { key: "ArrowRight" });
      fireEvent.keyDown(canvas, { key: "ArrowUp", altKey: true });
      expect(changed).toHaveBeenCalledTimes(2);
      fireEvent.keyDown(canvas, { key: "z", ctrlKey: true });
      expect(changed.mock.lastCall![0]).toBe(changed.mock.calls[0][0]);
      fireEvent.keyDown(canvas, { key: "z", ctrlKey: true });
      expect(changed.mock.lastCall![0]).toBe(original);
    });

    it("BAT-01B leaves typing, composition, clipboard and editing keys in the search field", async () => {
      const changed = setup(original, vi.fn(), { studio: true });
      const canvas = await studioCanvas();
      select();
      const search = screen.getByLabelText("搜尋框選類別");
      search.focus();
      fireEvent.change(search, { target: { value: "den" } });
      for (const input of [{ key: "ArrowRight" }, { key: "Delete" }, { key: "Enter", isComposing: true },
        { key: "2", keyCode: 229 }, { key: "c", ctrlKey: true }, { key: "v", ctrlKey: true },
        { key: "c", metaKey: true }, { key: "v", metaKey: true }]) {
        expect(fireEvent.keyDown(search, input)).toBe(true);
      }
      expect(search).toHaveValue("den");
      expect(search).toHaveFocus();
      expectGroup(canvas, 0);
      expect(button("復原")).toBeDisabled();
      expect(changed).not.toHaveBeenCalled();
    });
  });

  describe("BAT-03A mixed selection commands", () => {
    const a = { label: "scratch", shape_type: "rectangle", points: [[4, 5], [20, 22]], score: .456, source: "ai" };
    const b = { label: "dent", shape_type: "polygon", points: [[50, 10], [90, 10], [70, 50]], flags: { verified: true }, group_id: 7 };
    const c = { ...a, points: [[3, 40], [28, 66]], attributes: { camera: "left" } };
    const original = { shapes: [a, c, b], vendor: { host: "local" } };
    const relabeled = { ...original, shapes: [{ ...a, label: "stain" }, c, { ...b, label: "stain" }] };
    const button = (name: string) => screen.getByRole("button", { name });
    async function selectPair(lockedLabels = new Set<string>()) {
      const changed = setup(original, vi.fn(), { studio: true, labels: ["scratch", "dent", "stain"], lockedLabels });
      const canvas = await studioCanvas();
      fireEvent.click(screen.getByLabelText("勾選第 3 個物件"));
      fireEvent.click(screen.getByLabelText("勾選第 1 個物件"));
      return { canvas, changed };
    }
    it("commits a digit once, skips a repeat, removes the pair, then undoes twice and redoes just the label", async () => {
      const { canvas, changed } = await selectPair();
      fireEvent.keyDown(canvas, { key: "3" });
      expect(changed).toHaveBeenCalledExactlyOnceWith(relabeled);
      const after = changed.mock.lastCall![0];
      expect(after.shapes[1]).toBe(c);
      fireEvent.keyDown(canvas, { key: "3" });
      expect(changed).toHaveBeenCalledTimes(1);
      expect(screen.getByLabelText("已選物件數量")).toHaveTextContent("已選 2 / 3");
      fireEvent.keyDown(canvas, { key: "Delete" });
      expect(changed.mock.lastCall![0]).toStrictEqual({ ...original, shapes: [c] });
      expect(screen.getByLabelText("已選物件數量")).toHaveTextContent("已選 0 / 1");
      fireEvent.click(button("復原"));
      expect(changed.mock.lastCall![0]).toBe(after);
      fireEvent.click(button("復原"));
      expect(changed.mock.lastCall![0]).toBe(original);
      expect(button("復原")).toBeDisabled();
      fireEvent.click(button("重做"));
      expect(changed.mock.lastCall![0]).toBe(after);
      expect(changed).toHaveBeenCalledTimes(5);
      expect(button("重做")).toBeEnabled();
    });
    it.each(["search", "list"])("applies %s and explicit list delete to the whole group with canvas focus", async method => {
      const { changed, canvas } = await selectPair();
      if (method === "search") {
        const search = screen.getByLabelText("搜尋框選類別");
        fireEvent.change(search, { target: { value: "stai" } });
        fireEvent.keyDown(search, { key: "Enter" });
      } else {
        fireEvent.change(screen.getByLabelText("批次變更類別"), { target: { value: "stain" } });
      }
      expect(changed).toHaveBeenCalledExactlyOnceWith(relabeled);
      expect(canvas).toHaveFocus();
      fireEvent.click(button("刪除已選 2 個物件"));
      expect(changed).toHaveBeenCalledTimes(2);
      expect(changed.mock.lastCall![0].shapes).toStrictEqual([c]);
      expect(canvas).toHaveFocus();
      expect(screen.queryByLabelText("批次變更類別")).toBeNull();
    });
    it("discards the group when a new document replaces the same image before a command", async () => {
      mockCanvas();
      const props = { itemKey: "same", imageUrl: "blob:test", studio: true, labels: ["scratch", "dent", "stain"], onChange: vi.fn() };
      const { rerender } = render(<AnnotationCanvas {...props} annotation={original} />);
      const canvas = await studioCanvas();
      fireEvent.click(screen.getByLabelText("勾選第 3 個物件"));
      fireEvent.click(screen.getByLabelText("勾選第 1 個物件"));
      expect(screen.getByLabelText("批次變更類別")).toBeEnabled();
      rerender(<AnnotationCanvas {...props} annotation={{ shapes: [c, a, b] }} />);
      expect(screen.queryByLabelText("批次變更類別")).toBeNull();
      fireEvent.keyDown(canvas, { key: "3" });
      fireEvent.keyDown(canvas, { key: "Delete" });
      expect(props.onChange).not.toHaveBeenCalled();
      expect(button("復原")).toBeDisabled();
    });
    it("BAT-02B blocks a locked target and leaves no change or history in original view", async () => {
      const { changed, canvas } = await selectPair(new Set(["stain"]));
      fireEvent.keyDown(canvas, { key: "3" });
      expect(screen.getByRole("alert")).toHaveTextContent("stain");
      expect(screen.getByLabelText("目前類別")).toHaveValue("scratch");
      expect(within(screen.getByLabelText("批次變更類別")).getByRole("option", { name: /stain/ })).toBeDisabled();
      fireEvent.click(button("原圖"));
      expect(screen.getByLabelText("批次變更類別")).toBeDisabled();
      expect(button("刪除已選 2 個物件")).toBeDisabled();
      fireEvent.keyDown(canvas, { key: "Backspace" });
      fireEvent.click(button("標注結果"));
      expect(button("復原")).toBeDisabled();
      expect(changed).not.toHaveBeenCalled();
    });
  });

  describe("BAT-02B class locks", () => {
    const a = { label: "scratch", shape_type: "rectangle", points: [[3, 4], [5, 19]], score: .7 };
    const b = { label: "dent", shape_type: "rectangle", points: [[15, 15], [40, 40]] };
    const lock = new Set(["scratch"]);
    const button = (name: string) => screen.getByRole("button", { name });
    const blocked = () => expect(screen.getByRole("alert")).toHaveTextContent(/scratch.*鎖定.*解鎖/);

    it("rejects pointer, centered and polygon creation before starting a draft", async () => {
      const changed = setup({ shapes: [a, b] }, vi.fn(), { studio: true, lockedLabels: lock });
      const canvas = await studioCanvas();
      fireEvent.click(button("選取第 2 個框選"));
      fireEvent.pointerDown(canvas, { clientX: 60, clientY: 40, shiftKey: true });
      fireEvent.pointerMove(canvas, { clientX: 90, clientY: 70 });
      expect(screen.getByLabelText("已選物件數量")).toHaveTextContent("已選 1 / 2");
      fireEvent.pointerUp(canvas);
      blocked();
      fireEvent.click(button("新增置中框"));
      blocked();
      fireEvent.click(button("多邊形"));
      clickCanvas(canvas, 70, 30);
      blocked();
      expect(screen.queryByRole("button", { name: "取消草稿" })).toBeNull();
      expect(button("復原")).toBeDisabled();
      expect(changed).not.toHaveBeenCalled();
    });

    it("blocks relabel in either direction, keyboard and search, while an unrelated delete can be undone", async () => {
      const poly = { label: "dent", shape_type: "polygon", points: [[50, 10], [90, 10], [70, 50]] };
      const changed = setup({ shapes: [a, b, poly] }, vi.fn(), { studio: true, lockedLabels: lock, initialLabel: "dent" });
      const canvas = await studioCanvas();
      expect(button("刪除第 1 個框選")).toBeDisabled();
      fireEvent.change(screen.getByLabelText("第 1 個框選類別"), { target: { value: "dent" } });
      fireEvent.click(button("選取第 2 個框選"));
      for (const name of ["第 2 個框選類別", "第 3 個多邊形類別"]) {
        const picker = screen.getByLabelText(name);
        fireEvent.change(picker, { target: { value: "scratch" } });
        expect(picker).toHaveValue("dent");
        blocked();
      }
      fireEvent.keyDown(canvas, { key: "1" });
      blocked();
      const search = screen.getByLabelText("搜尋框選類別");
      fireEvent.change(search, { target: { value: "scra" } });
      fireEvent.keyDown(search, { key: "Enter" });
      expect(screen.getByLabelText("目前類別")).toHaveValue("dent");
      expect(changed).not.toHaveBeenCalled();
      expect(button("復原")).toBeDisabled();
      fireEvent.keyDown(canvas, { key: "Delete" });
      expect(changed.mock.lastCall![0].shapes).toEqual([a, poly]);
      fireEvent.click(button("復原"));
      expect(changed.mock.lastCall![0].shapes).toEqual([a, b, poly]);
      expect(screen.queryByRole("alert")).toBeNull();
    });

    it("rejects a mixed cleanup atomically and preserves both history stacks until unlocked", async () => {
      mockCanvas();
      const tiny = { ...b, points: [[15, 15], [30, 16]] };
      const props = { itemKey: "a", imageUrl: "blob:test", studio: true, labels: ["scratch", "dent"],
        annotation: { shapes: [tiny, a, b] }, onChange: vi.fn() };
      const { rerender } = render(<AnnotationCanvas {...props} lockedLabels={lock} />);
      const canvas = await studioCanvas();
      fireEvent.click(screen.getByText("輔助"));
      fireEvent.click(button("清理小框"));
      blocked();
      expect(props.onChange).not.toHaveBeenCalled();
      expect(button("復原")).toBeDisabled();
      rerender(<AnnotationCanvas {...props} />);
      fireEvent.click(button("清理小框"));
      expect(props.onChange.mock.lastCall![0].shapes).toEqual([b]);
      rerender(<AnnotationCanvas {...props} lockedLabels={lock} />);
      fireEvent.click(button("選取第 1 個框選"));
      fireEvent.keyDown(canvas, { key: "z", metaKey: true });
      blocked();
      expect(button("選取第 1 個框選")).toHaveAttribute("aria-pressed", "true");
      expect(button("重做")).toBeDisabled();
      expect(props.onChange).toHaveBeenCalledTimes(1);
      rerender(<AnnotationCanvas {...props} />);
      fireEvent.click(button("復原"));
      expect(props.onChange.mock.lastCall![0]).toBe(props.annotation);
      rerender(<AnnotationCanvas {...props} lockedLabels={lock} />);
      fireEvent.click(button("重做"));
      blocked();
      expect(props.onChange).toHaveBeenCalledTimes(2);
      rerender(<AnnotationCanvas {...props} />);
      fireEvent.click(button("重做"));
      expect(props.onChange.mock.lastCall![0].shapes).toEqual([b]);
      expect(props.onChange).toHaveBeenCalledTimes(3);
    });
  });

  describe("BAT-01A canvas and list selection", () => {
    const a = { label: "scratch", shape_type: "rectangle", points: [[10, 10], [40, 40]] };
    const b = { label: "scratch", shape_type: "polygon", points: [[50, 10], [90, 10], [70, 50]] };
    const c = { ...a, label: "dent", points: [[5, 55], [35, 75]] };
    const shapes = [a, b, c, { ...a, shape_type: "vendor_curve" }];
    const check = (slot: number) => screen.getByLabelText(`勾選第 ${slot} 個物件`);
    function shiftClick(canvas: HTMLCanvasElement, x: number, y: number) {
      const event = { clientX: x, clientY: y, shiftKey: true };
      fireEvent.pointerDown(canvas, event);
      fireEvent.pointerUp(canvas, event);
      fireEvent.click(canvas, event);
    }
    function expectSelection(canvas: HTMLCanvasElement, ...slots: number[]) {
      const rows = within(screen.getByLabelText("標注物件清單")).getAllByRole("listitem");
      expect(screen.getByLabelText("已選物件數量")).toHaveTextContent(`已選 ${slots.length} / ${rows.length}`);
      const selected = canvas.parentElement!.querySelectorAll(".canvas-outline-layer [data-selected=true]");
      expect(Array.from(selected, (el) => el.getAttribute("data-shape-id")))
        .toEqual(slots.map((slot) => rows[slot - 1].dataset.shapeId));
      for (const [index, row] of rows.entries()) {
        const active = slots.includes(index + 1);
        expect(row.classList.contains("selected")).toBe(active);
        const button = row.querySelector("button.box-select");
        if (button) {
          expect(button).toHaveAttribute("aria-pressed", String(active));
          expect((check(index + 1) as HTMLInputElement).checked).toBe(active);
        }
      }
    }

    it("reports every selected ID, even when removing a non-primary member of a multi-selection", async () => {
      const report = vi.fn();
      const changed = setup({ shapes }, vi.fn(), { studio: true, onSelectionChange: report });
      const canvas = await studioCanvas();
      const [first, second, third] = within(screen.getByLabelText("標注物件清單"))
        .getAllByRole("listitem").map((row) => row.dataset.shapeId);
      fireEvent.keyDown(canvas, { key: "v" });
      clickCanvas(canvas, 20, 20);
      shiftClick(canvas, 70, 25);
      expect(report).toHaveBeenLastCalledWith({ id: second, ids: new Set([first, second]), canHandoff: false });
      fireEvent.click(check(3));
      const all = report.mock.lastCall![0];
      fireEvent.click(check(1));
      expect(report).toHaveBeenLastCalledWith({ id: third, ids: new Set([second, third]), canHandoff: false });
      expect(all).toEqual({ id: third, ids: new Set([first, second, third]), canHandoff: false });
      fireEvent.click(check(3));
      expect(report).toHaveBeenLastCalledWith({ id: second, ids: new Set([second]), canHandoff: true });
      fireEvent.keyDown(canvas, { key: "Escape" });
      expect(report).toHaveBeenLastCalledWith(null);
      expect(changed).not.toHaveBeenCalled();
    });

    it("keeps same-label rectangle and polygon IDs in sync across Shift, checkboxes and clear", async () => {
      const changed = setup({ shapes }, vi.fn(), { studio: true });
      const canvas = await studioCanvas();
      fireEvent.keyDown(canvas, { key: "v" });
      clickCanvas(canvas, 22, 22);
      expectSelection(canvas, 1);
      shiftClick(canvas, 50, 10);
      expectSelection(canvas, 1, 2);
      expect(canvas.parentElement!.querySelector("[data-handle], [data-vertex-index]")).toBeNull();
      expect(screen.queryByLabelText("勾選第 4 個物件")).toBeNull();
      fireEvent.click(check(1));
      expectSelection(canvas, 2);
      expect(canvas.parentElement!.querySelectorAll("[data-vertex-index]")).toHaveLength(3);
      expect(canvas.parentElement!.querySelector("[data-vertex-active=true]")).toBeNull();
      fireEvent.click(check(1));
      expectSelection(canvas, 1, 2);
      expect(canvas.parentElement!.querySelector("[data-handle], [data-vertex-index]")).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "清除選取" }));
      expectSelection(canvas);
      expect(canvas).toHaveFocus();
      expect(changed).not.toHaveBeenCalled();
    });

    it("toggles a resize corner without resizing, replaces with plain click, cycles and clears with Esc or blank space", async () => {
      const changed = setup({ shapes }, vi.fn(), { studio: true });
      const canvas = await studioCanvas();
      fireEvent.keyDown(canvas, { key: "v" });
      clickCanvas(canvas, 20, 20);
      shiftClick(canvas, 10, 10);
      expectSelection(canvas);
      shiftClick(canvas, 10, 10);
      shiftClick(canvas, 70, 30);
      expectSelection(canvas, 1, 2);
      fireEvent.keyDown(canvas, { key: "]" });
      expectSelection(canvas, 3);
      fireEvent.click(check(1));
      clickCanvas(canvas, 70, 30);
      expectSelection(canvas, 2);
      fireEvent.click(check(3));
      fireEvent.keyDown(canvas, { key: "Escape" });
      expectSelection(canvas);
      fireEvent.click(check(1));
      fireEvent.click(check(2));
      clickCanvas(canvas, 97, 72);
      expectSelection(canvas);
      expect(changed).not.toHaveBeenCalled();
    });

    it("restores the full selection after cancelling a gesture and still Shift-draws overlapping boxes in B", async () => {
      const changed = setup({ shapes }, vi.fn(), { studio: true });
      const canvas = await studioCanvas();
      fireEvent.click(check(1));
      fireEvent.click(check(2));
      fireEvent.keyDown(canvas, { key: "b" });
      const start = { shiftKey: true, clientX: 10, clientY: 10 };
      const end = { shiftKey: true, clientX: 60, clientY: 35 };
      fireEvent.pointerDown(canvas, start);
      fireEvent.pointerMove(canvas, end);
      fireEvent.keyDown(canvas, { key: "Escape" });
      fireEvent.pointerUp(canvas, end);
      expectSelection(canvas, 1, 2);
      expect(changed).not.toHaveBeenCalled();
      fireEvent.pointerDown(canvas, start);
      fireEvent.pointerMove(canvas, end);
      fireEvent.pointerUp(canvas, end);
      expect(changed).toHaveBeenCalledTimes(1);
      expect(changed.mock.lastCall![0].shapes).toEqual([...shapes,
        expect.objectContaining({ shape_type: "rectangle", points: [[10, 10], [60, 35]] })]);
      expectSelection(canvas, 5);
    });

    it("keeps keyboard focus for checkbox navigation and returns pointer users to canvas shortcuts", async () => {
      const changed = setup({ shapes }, vi.fn(), { studio: true });
      const canvas = await studioCanvas();
      check(1).focus();
      fireEvent.click(check(1), { detail: 0 });
      expect(check(1)).toHaveFocus();
      fireEvent.click(screen.getByRole("button", { name: "選取第 2 個多邊形" }), { shiftKey: true });
      expectSelection(canvas, 1, 2);
      check(3).focus();
      fireEvent.click(check(3), { detail: 1 });
      expect(canvas).toHaveFocus();
      expectSelection(canvas, 1, 2, 3);
      fireEvent.keyDown(canvas, { key: "Escape" });
      expectSelection(canvas);
      expect(changed).not.toHaveBeenCalled();
    });

    it("prunes hidden members, ignores protected shapes and disables toggles during drafts and original view", async () => {
      const changed = setup({ shapes }, vi.fn(), { studio: true });
      const canvas = await studioCanvas();
      fireEvent.click(check(1));
      fireEvent.click(check(3));
      fireEvent.click(screen.getByLabelText("顯示「scratch」"));
      expectSelection(canvas, 3);
      expect(check(1)).toBeDisabled();
      fireEvent.click(screen.getByLabelText("顯示「scratch」"));
      expectSelection(canvas, 3);
      fireEvent.click(screen.getByRole("button", { name: "原圖" }));
      expect(check(2)).toBeDisabled();
      fireEvent.click(screen.getByRole("button", { name: "標注結果" }));
      fireEvent.click(screen.getByRole("button", { name: "多邊形" }));
      fireEvent.pointerDown(canvas, { clientX: 50, clientY: 55 });
      expect(check(1)).toBeDisabled();
      fireEvent.keyDown(canvas, { key: "Escape" });
      expectSelection(canvas);
      expect(changed).not.toHaveBeenCalled();
    });
  });

  it("GEO-01A relabels only the moved polygon by digit and search, keeping its selected ID, score and metadata", async () => {
    const a = { label: "scratch", shape_type: "rectangle", points: [[1, 1], [7, 6]] };
    const b = { label: "scratch", shape_type: "polygon", points: [[20.25, 10], [60, 10], [60, 50], [20, 50]],
      id: "vendor-id", score: 0.45678, group_id: 0, flags: { tiny: true }, source: "camera",
      attributes: { model: { names: ["x", "y"] } }, vendor: { lot: 3 } };
    const c = { label: "scratch", shape_type: "vendor_curve", points: [[20, 20], [30, 30]] };
    const d = { ...a, points: [[80, 60], [90, 60], [90, 70], [80, 70]] };
    const input = { shapes: [a, b, c, d], flags: { batch: true } };
    const before = JSON.stringify(input);
    const selection = vi.fn();
    const changed = setup(input, vi.fn(), { studio: true, onSelectionChange: selection, labels: ["scratch", "dent", "chip[2]"] });
    const canvas = await studioCanvas();
    vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue(new DOMRect(-20, -16, 200, 160));
    fireEvent.pointerDown(canvas, { clientX: 60, clientY: 44 });
    const id = selection.mock.lastCall![0].id;
    fireEvent.pointerMove(canvas, { clientX: 70, clientY: 44 });
    fireEvent.pointerUp(canvas, { clientX: 70, clientY: 44 });
    const moved = changed.mock.lastCall![0];
    const points = [[25.25, 10], [65, 10], [65, 50], [25, 50]];
    expect(moved.shapes[1].points).toEqual(points);
    fireEvent.keyDown(canvas, { key: "2" });
    expect(changed).toHaveBeenCalledTimes(2);
    const dent = changed.mock.lastCall![0];
    expect(dent.shapes[1]).toStrictEqual({ ...b, label: "dent", points });
    expect(dent.shapes[1].points).toBe(moved.shapes[1].points);
    expect(screen.getByLabelText("目前類別")).toHaveValue("dent");
    expect(screen.getByLabelText("第 2 個多邊形類別")).toHaveValue("dent");
    expect(canvas.parentElement!.querySelector(".canvas-caption-layer")).toHaveTextContent("dent 46%");
    fireEvent.keyDown(canvas, { key: "2" });
    expect(changed).toHaveBeenCalledTimes(2);
    fireEvent.keyDown(canvas, { key: "/" });
    const search = screen.getByLabelText("搜尋框選類別");
    expect(search).toHaveFocus();
    fireEvent.change(search, { target: { value: "[2]" } });
    fireEvent.keyDown(search, { key: "Enter" });
    expect(canvas).toHaveFocus();
    expect(changed).toHaveBeenCalledTimes(3);
    const result = changed.mock.lastCall![0];
    expect(result).toStrictEqual({ ...input, shapes: [a, { ...b, label: "chip[2]", points }, c, d] });
    for (const index of [0, 2, 3]) expect(result.shapes[index]).toBe(input.shapes[index]);
    expect(JSON.stringify(input)).toEqual(before);
    expect(JSON.stringify(result)).not.toContain(id);
    expect(selection.mock.lastCall![0]).toEqual({ id, ids: new Set([id]), canHandoff: true });
    expect(screen.getByLabelText("第 2 個多邊形類別").closest(".box-row")).toHaveAttribute("data-shape-id", id);
    fireEvent.keyDown(canvas, { key: "z", ctrlKey: true });
    expect(changed.mock.lastCall![0]).toBe(dent);
    fireEvent.keyDown(canvas, { key: "z", ctrlKey: true });
    expect(changed.mock.lastCall![0]).toBe(moved);
  });

  it("GEO-01A relabels the requested polygon row by ID after reordering identical legacy imports", async () => {
    const ring = { label: "legacy", shape_type: "polygon", points: [[10, 10], [45, 10], [25, 50], [10, 10]],
      score: 0, metadata: { lot: [5] }, flags: { review: false } };
    const other = { ...ring, metadata: { lot: [6] } };
    const protectedShape = { ...ring, mask: "pixels" };
    const input = { shapes: [ring, protectedShape, other] };
    const changed = setup(input, vi.fn(), { studio: true });
    const canvas = await studioCanvas();
    const first = screen.getByRole("button", { name: "選取第 1 個多邊形" });
    const id = first.closest(".box-row")!.getAttribute("data-shape-id");
    fireEvent.click(first);
    fireEvent.keyDown(canvas, { key: "]", ctrlKey: true });
    const reordered = changed.mock.lastCall![0];
    expect(reordered.shapes).toEqual([other, protectedShape, ring]);
    const picker = screen.getByLabelText("第 3 個多邊形類別");
    expect(picker.closest(".box-row")).toHaveAttribute("data-shape-id", id);
    expect(within(picker).getAllByRole("option").map((option) => option.textContent)).toEqual(["legacy", "scratch", "dent"]);
    expect(screen.queryByLabelText("第 2 個多邊形類別")).toBeNull();
    fireEvent.change(picker, { target: { value: "legacy" } });
    expect(changed).toHaveBeenCalledTimes(1);
    fireEvent.change(picker, { target: { value: "dent" } });
    expect(changed).toHaveBeenCalledTimes(2);
    const edited = changed.mock.lastCall![0];
    expect(edited.shapes[0]).toBe(other);
    expect(edited.shapes[1]).toBe(protectedShape);
    expect(edited.shapes[2]).toStrictEqual({ ...ring, label: "dent", points: ring.points.slice(0, -1) });
    expect(ring.points).toHaveLength(4);
    expect(picker).toHaveValue("dent");
    expect(screen.getByLabelText("第 1 個多邊形類別")).toHaveValue("legacy");
    expect(screen.getByLabelText("目前類別")).toHaveValue("scratch");
    fireEvent.click(screen.getByRole("button", { name: "復原" }));
    expect(changed.mock.lastCall![0]).toBe(reordered);
    fireEvent.click(screen.getByRole("button", { name: "重做" }));
    expect(changed.mock.lastCall![0]).toBe(edited);
  });

  it("GEO-01A relabels an unselected polygon row without changing a same-name selected vertex", async () => {
    const a = { label: "scratch", shape_type: "polygon", points: [[10, 10], [40, 10], [25, 45]] };
    const b = { ...a, points: [[55, 10], [90, 10], [60, 50]] };
    const changed = setup({ shapes: [a, b] }, vi.fn(), { studio: true });
    const canvas = await studioCanvas();
    clickCanvas(canvas, 10, 10);
    const picker = screen.getByLabelText("第 2 個多邊形類別");
    fireEvent.change(picker, { target: { value: "dent" } });
    expect(changed.mock.lastCall![0].shapes).toEqual([a, { ...b, label: "dent" }]);
    expect(screen.getByRole("button", { name: "選取第 1 個多邊形" })).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(screen.getByLabelText("顯示「dent」"));
    expect(picker).toBeDisabled();
    fireEvent.keyDown(canvas, { key: "2" });
    expect(changed.mock.lastCall![0].shapes).toEqual([{ ...a, label: "dent" }, { ...b, label: "dent" }]);
    expect(picker).toBeEnabled();
    expect(canvas.parentElement!.querySelector("[data-vertex-active=true]")).toHaveAttribute("data-vertex-index", "0");
    expect(changed).toHaveBeenCalledTimes(2);
  });

  it("GEO-01A relabels no polygon while drafting, viewing the original or editing a read-only file", async () => {
    mockCanvas();
    const props = { itemKey: "a", imageUrl: "blob:test", studio: true, labels: ["scratch", "dent"], onChange: vi.fn(),
      annotation: { shapes: [{ label: "scratch", shape_type: "polygon", points: [[10, 10], [40, 10], [25, 45]] }] } };
    const { rerender } = render(<AnnotationCanvas {...props} />);
    const canvas = await studioCanvas();
    const picker = screen.getByLabelText("第 1 個多邊形類別");
    fireEvent.click(screen.getByRole("button", { name: "多邊形" }));
    fireEvent.pointerDown(canvas, { clientX: 60, clientY: 40 });
    expect(picker).toBeDisabled();
    fireEvent.keyDown(canvas, { key: "Escape" });
    clickCanvas(canvas, 10, 10);
    fireEvent.click(screen.getByRole("button", { name: "原圖" }));
    expect(picker).toBeDisabled();
    fireEvent.keyDown(canvas, { key: "2" });
    fireEvent.click(screen.getByRole("button", { name: "標注結果" }));
    expect(picker).toBeEnabled();
    rerender(<AnnotationCanvas {...props} readOnly />);
    expect(picker).toBeDisabled();
    fireEvent.keyDown(canvas, { key: "2" });
    expect(props.onChange).not.toHaveBeenCalled();
  });

  it("GEO-01A uses six CSS pixels for vertices and edges, including the closing edge of concave imports", () => {
    const points = [[10, 10], [90, 10], [90, 30], [35, 30], [35, 70], [10, 70], [10, 10]];
    const at = (x: number, y: number, scaleX = 2, scaleY = 2) => hitTest(points, { x, y, scaleX, scaleY });
    expect(at(10, 7)).toMatchObject({ part: "vertex", index: 0 });
    expect(at(7, 7)).toBeNull();
    expect(at(50, 7)).toMatchObject({ part: "edge", index: 0 });
    expect(at(50, 6.99)).toBeNull();
    expect(at(7, 50)).toMatchObject({ part: "edge", index: 5 });
    expect(at(50, 4, 2, 1)).toMatchObject({ part: "edge", index: 0 });
    expect(at(50, 3.99, 2, 1)).toBeNull();
    expect(at(20, 45)).toMatchObject({ part: "interior" });
    expect(at(60, 45)).toBeNull();
    expect(at(20, 45, 0, 1)).toBeNull();
    expect(at(NaN, 30)).toBeNull();
    expect(hitTest(points.slice().reverse(), { x: 20, y: 45, scaleX: 1, scaleY: 1 })).toMatchObject({ part: "interior" });
  });

  it("GEO-01A selects B by its stable ID at 200% after panning and cannot reselect it while hidden", async () => {
    const shapes = [
      { label: "scratch", shape_type: "rectangle", points: [[0, 0], [40, 12]] },
      { label: "region", shape_type: "polygon", points: [[50, 30], [80, 30], [80, 60], [50, 60]] },
      { label: "legacy", shape_type: "vendor_curve", points: [[50, 30], [80, 60]] },
      { label: "dent", shape_type: "rectangle", points: [[85, 30], [95, 30], [95, 50], [85, 50]] },
    ];
    const selection = vi.fn();
    const onChange = setup({ shapes }, vi.fn(), { studio: true, onSelectionChange: selection });
    const canvas = await studioCanvas();
    const frame = canvas.closest(".canvas-frame")!;
    const rows = within(screen.getByLabelText("標注物件清單")).getAllByRole("listitem");
    const ids = rows.map((row) => row.dataset.shapeId);
    Object.defineProperties(frame, { clientWidth: { value: 92 }, clientHeight: { value: 80 } });
    fireEvent.click(within(rows[0]).getByRole("button", { name: /選取/ }));
    fireEvent.keyDown(canvas, { key: "z" });
    expect(screen.getByText("200%")).toBeVisible();
    expect(canvas.style.width).toBe("100%");
    expect(parseFloat(canvas.parentElement!.style.width)).toBeCloseTo(200);
    fireEvent.keyDown(canvas, { key: "Escape" });
    fireEvent.keyDown(canvas, { key: "v" });
    frame.scrollLeft = frame.scrollTop = 0;
    fireEvent.pointerDown(canvas, { button: 1, clientX: 85, clientY: 55 });
    fireEvent.pointerMove(canvas, { clientX: 5, clientY: 15 });
    fireEvent.pointerUp(canvas);
    expect([frame.scrollLeft, frame.scrollTop]).toEqual([80, 40]);
    vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue(new DOMRect(-frame.scrollLeft, -frame.scrollTop, 200, 160));
    function selectB() {
      fireEvent.pointerDown(canvas, { clientX: 50, clientY: 50 });
      fireEvent.pointerUp(canvas, { clientX: 50, clientY: 50 });
    }
    selectB();
    expect(selection.mock.lastCall![0]).toStrictEqual({ id: ids[1], ids: new Set([ids[1]]), canHandoff: true });
    const button = within(rows[1]).getByRole("button", { name: /選取.*多邊形/ });
    expect(button).toHaveAttribute("aria-pressed", "true");
    expect(canvas.parentElement!.querySelector(".canvas-outline-layer [data-selected=true]")).toHaveAttribute("data-shape-id", ids[1]);
    expect(canvas.parentElement!.querySelector("[data-handle]")).toBeNull();
    fireEvent.keyDown(canvas, { key: "ArrowRight" });
    fireEvent.keyDown(canvas, { key: "Escape" });
    expect(selection).toHaveBeenLastCalledWith(null);
    fireEvent.click(button);
    expect(selection.mock.lastCall![0]?.id).toBe(ids[1]);
    fireEvent.click(screen.getByLabelText("顯示「region」"));
    expect(button).toBeDisabled();
    expect(selection).toHaveBeenLastCalledWith(null);
    selectB();
    expect(selection).toHaveBeenLastCalledWith(null);
    fireEvent.keyDown(canvas, { key: "]" });
    expect(selection.mock.lastCall![0]?.id).toBe(ids[0]);
    fireEvent.keyDown(canvas, { key: "]" });
    expect(selection.mock.lastCall![0]?.id).toBe(ids[3]);
    fireEvent.click(screen.getByLabelText("顯示「region」"));
    fireEvent.keyDown(canvas, { key: "[" });
    expect(selection.mock.lastCall![0]?.id).toBe(ids[1]);
    fireEvent.click(screen.getByText("類別顯示"));
    fireEvent.click(screen.getByRole("button", { name: "只顯示「dent」" }));
    selectB();
    expect(selection).toHaveBeenLastCalledWith(null);
    expect(onChange).not.toHaveBeenCalled();
  });

  it("GEO-01A prioritizes polygon vertices and edges over interiors and cycles overlaps by ID", async () => {
    const shapes = [
      { label: "vertex", shape_type: "polygon", points: [[30, 30], [65, 30], [65, 65]] },
      { label: "edge", shape_type: "polygon", points: [[10, 27], [60, 27], [65, 55], [10, 55]] },
      { label: "inside", shape_type: "rectangle", points: [[16, 12], [45, 43]] },
    ];
    const selection = vi.fn();
    const onChange = setup({ shapes }, vi.fn(), { studio: true, onSelectionChange: selection });
    const canvas = await studioCanvas();
    const ids = within(screen.getByLabelText("標注物件清單")).getAllByRole("listitem").map((row) => row.dataset.shapeId);
    for (const id of ids) {
      fireEvent.pointerDown(canvas, { clientX: 30, clientY: 27 });
      fireEvent.pointerUp(canvas);
      expect(selection.mock.lastCall![0]?.id).toBe(id);
    }
    fireEvent.keyDown(canvas, { key: "Escape" });
    fireEvent.pointerDown(canvas, { clientX: 30, clientY: 27, shiftKey: true });
    fireEvent.pointerMove(canvas, { clientX: 60, clientY: 48 });
    fireEvent.pointerUp(canvas);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.lastCall![0].shapes.slice(0, 3)).toStrictEqual(shapes);
    expect(onChange.mock.lastCall![0].shapes[3].points).toEqual([[30, 27], [60, 48]]);
  });

  it("GEO-01B lists and draws mixed shapes once in document order, including after a layer change", async () => {
    const shapes = [
      { label: "scratch", shape_type: "rectangle", points: [[4, 5], [17, 20]] },
      { label: "region", shape_type: "polygon", points: [[20, 5], [39, 6], [24, 18]], score: 0.55 },
      { label: "vendor", shape_type: "vendor_curve", points: [[40, 30], [45, 32]], custom: { note: "keep" } },
      { label: "dent", shape_type: "rectangle", points: [[60, 10], [80, 10], [80, 40], [60, 40]] },
    ];
    const onChange = setup({ shapes }, vi.fn(), { studio: true });
    const canvas = await studioCanvas();
    const frame = canvas.parentElement!;
    const list = screen.getByLabelText("標注物件清單");
    const rows = () => Array.from(list.querySelectorAll<HTMLElement>(".box-row"));
    const captions = () => Array.from(frame.querySelectorAll(".canvas-caption"), (caption) => caption.textContent);
    const outlines = () => Array.from(frame.querySelectorAll(".canvas-outline-layer [data-shape-id]"));
    const ids = (nodes: Element[]) => nodes.map((node) => node.getAttribute("data-shape-id"));
    const original = rows();
    expect(original).toHaveLength(4);
    expect(original.map((row) => row.querySelector(".box-select")?.textContent)).toEqual(["01", "02", "03", "04"]);
    expect(original[0]).toHaveTextContent("矩形");
    expect(original[1]).toHaveTextContent(/region.*多邊形/);
    expect(original[2]).toHaveTextContent(/vendor.*vendor_curve.*唯讀/);
    expect(original[3].querySelector("select")).toHaveValue("dent");
    expect(frame.querySelectorAll("svg")).toHaveLength(1);
    expect(frame.querySelectorAll("rect, polygon, polyline")).toHaveLength(4);
    expect(ids(outlines())).toEqual(ids(original));
    expect(new Set(ids(outlines())).size).toBe(4);
    expect(captions()).toEqual(["scratch", "region 55%", "vendor", "dent"]);
    fireEvent.click(screen.getByLabelText("顯示「region」"));
    expect(ids(outlines())).toEqual(ids([original[0], original[2], original[3]]));
    expect(captions()).toEqual(["scratch", "vendor", "dent"]);
    fireEvent.click(screen.getByLabelText("顯示「region」"));
    fireEvent.click(within(original[3]).getByRole("button", { name: /選取/ }));
    fireEvent.keyDown(canvas, { key: "[", ctrlKey: true });
    expect(onChange.mock.lastCall![0].shapes).toEqual([shapes[3], shapes[1], shapes[2], shapes[0]]);
    expect(ids(rows())).toEqual(ids([original[3], original[1], original[2], original[0]]));
    expect(ids(outlines())).toEqual(ids(rows()));
    expect(captions()).toEqual(["dent", "region 55%", "vendor", "scratch"]);
    expect(context.stroke).not.toHaveBeenCalled();
    expect(context.strokeRect).not.toHaveBeenCalled();
    expect(context.fillText).not.toHaveBeenCalled();
  });

  it("GEO-01B explains protected imports without exposing rectangle actions or altering their data", async () => {
    const shapes = [
      { label: "outside", shape_type: "rectangle", points: [[90, 30], [110, 40]] },
      { label: "angle", shape_type: "rotation", points: [[1, 4], [8, 2], [10, 9], [3, 11]] },
      { label: "legacy", shape_type: "vendor_path", points: [[5, 6]] },
      { label: "broken", shape_type: "polygon", points: [[2, 2], [4, 4], [NaN, 0]] },
      { label: "mask", shape_type: "rectangle", points: [[1, 2], [2, 3]], mask: "opaque" },
    ];
    const onChange = setup({ shapes }, vi.fn(), { studio: true });
    const canvas = await studioCanvas();
    const list = screen.getByLabelText("標注物件清單");
    const rows = Array.from(list.querySelectorAll(".box-row"));
    expect(rows).toHaveLength(5);
    for (const row of rows) {
      expect(row).toHaveTextContent("唯讀");
      expect(row.querySelector("select, button:enabled")).toBeNull();
    }
    expect(rows[0]).toHaveTextContent(/無效|超出/);
    expect(rows[1]).toHaveTextContent("旋轉框");
    expect(rows[2]).toHaveTextContent("vendor_path");
    expect(rows[3]).toHaveTextContent("無效");
    expect(rows[4]).toHaveTextContent("遮罩");
    expect(canvas.parentElement!.querySelector(".canvas-box, [data-handle], [points*='NaN']")).toBeNull();
    fireEvent.keyDown(canvas, { key: "]" });
    fireEvent.keyDown(canvas, { key: "Delete" });
    fireEvent.click(screen.getByText("輔助"));
    expect(screen.getByRole("button", { name: "清理小框" })).toBeDisabled();
    expect(onChange).not.toHaveBeenCalled();
  });

  it("GEO-01B uses the verified item size for dimensionless sidecars and shows no edit handles in read-only mode", () => {
    // Inspect the rows before Image.onload supplies the natural dimensions.
    const shape = { label: "scratch", shape_type: "rectangle", points: [[2, 2], [40, 30]] };
    const onChange = setup({ shapes: [shape, { ...shape, points: [[2, 2], [41, 30]] }] }, vi.fn(), {
      studio: true, readOnly: true, readOnlyMessage: "來源已鎖定", imageSize: { width: 40, height: 30 },
    });
    const rows = within(screen.getByLabelText("標注物件清單")).getAllByRole("listitem");
    expect(rows[0]).toHaveTextContent("矩形 · 唯讀");
    expect(rows[1]).toHaveTextContent("超出影像");
    expect(screen.getByText("來源已鎖定")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "選取第 1 個框選" }));
    expect(screen.getByLabelText("第 1 個框選類別")).toBeDisabled();
    expect(screen.getByRole("button", { name: "刪除第 1 個框選" })).toBeDisabled();
    expect(screen.getByLabelText("圖片與標注框").parentElement!.querySelector("[data-handle]")).toBeNull();
    expect(onChange).not.toHaveBeenCalled();
  });

  it("GEO-01B hides the mixed overlay, handles, suggestions and captions in original mode", async () => {
    const rect = { label: "scratch", shape_type: "rectangle", points: [[2, 2], [10, 8]] };
    const region = { label: "dent", shape_type: "polygon", points: [[5, 2], [23, 6], [15, 16]] };
    const onChange = setup({ shapes: [rect, region] }, vi.fn(), { studio: true, suggestionShapes: [rect] });
    const canvas = await studioCanvas();
    const frame = canvas.parentElement!;
    fireEvent.click(screen.getByRole("button", { name: "選取第 1 個框選" }));
    expect(frame.querySelectorAll("[data-handle]")).toHaveLength(8);
    expect(frame.querySelectorAll(".canvas-caption")).toHaveLength(3);
    fireEvent.click(screen.getByText("輔助"));
    fireEvent.click(screen.getByRole("button", { name: "原圖" }));
    expect(frame.querySelector("svg, .canvas-caption-layer, [data-handle]")).toBeNull();
    expect(screen.getByLabelText("第 1 個框選類別")).toBeDisabled();
    fireEvent.keyDown(canvas, { key: "Delete" });
    fireEvent.click(screen.getByRole("button", { name: "標注結果" }));
    expect(frame.querySelectorAll(".canvas-outline-layer polygon")).toHaveLength(1);
    expect(onChange).not.toHaveBeenCalled();
  });

  it("UI-03A keeps one vector layer above the native bitmap, including hidden classes and suggestions", async () => {
    const scratch = { label: "scratch", shape_type: "rectangle", points: [[10, 10], [40, 40]] };
    const region = { label: "dent", shape_type: "polygon", points: [[4, 5], [18, 5], [18, 24]] };
    const onChange = setup({ shapes: [scratch, region] }, vi.fn(), {
      studio: true, suggestionShapes: [{ ...scratch, points: [[75, 65], [50, 40]] }, region],
    });
    const canvas = await studioCanvas();
    const parent = canvas.parentElement!;
    expect(parent.querySelectorAll("canvas")).toHaveLength(1);
    expect(parent.querySelectorAll("svg")).toHaveLength(1);
    const overlay = parent.querySelector(".canvas-outline-layer")!;
    expect(overlay).toHaveAttribute("viewBox", "0 0 100 80");
    expect(overlay).toHaveAttribute("aria-hidden", "true");
    expect(overlay.querySelectorAll("rect")).toHaveLength(2);
    expect(overlay.querySelectorAll("polygon")).toHaveLength(2);
    expect(overlay.querySelector("polygon")).toHaveAttribute("points", "4,5 18,5 18,24");
    const preview = overlay.querySelector(".canvas-suggestions-layer rect");
    expect(preview).toHaveAttribute("x", "50");
    expect(preview).toHaveAttribute("width", "25");
    expect(context.strokeRect).not.toHaveBeenCalled();
    expect(context.fillRect).not.toHaveBeenCalled();
    expect(context.stroke).not.toHaveBeenCalled();
    fireEvent.click(screen.getByLabelText("顯示「dent」"));
    expect(overlay.querySelectorAll("polygon")).toHaveLength(0);
    fireEvent.click(screen.getByLabelText("顯示「scratch」"));
    expect(overlay.querySelectorAll("rect")).toHaveLength(0);
    expect(parent.querySelectorAll(".canvas-caption")).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "原圖" }));
    expect(parent.querySelector("svg, .canvas-caption-layer")).toBeNull();
    expect(onChange).not.toHaveBeenCalled();
  });

  it("UI-03A aligns all handles with zoomed and panned image coordinates and keeps their screen size", async () => {
    const box = { label: "scratch", shape_type: "rectangle", points: [[10, 10], [50, 40]] };
    const onChange = setup({ shapes: [box] }, vi.fn(), { studio: true });
    const canvas = await studioCanvas();
    const parent = canvas.parentElement!;
    vi.mocked(context.drawImage).mockClear();
    fireEvent.keyDown(canvas, { key: "]" });
    const handles = parent.querySelectorAll("[data-handle]");
    expect(handles).toHaveLength(8);
    const corner = parent.querySelector('[data-handle="se"]')!;
    expect(corner).toHaveAttribute("width", "8");
    fireEvent.keyDown(canvas, { key: "+" });
    const scale = 1.1;
    expect(canvas).toHaveAttribute("width", "100");
    expect(canvas).toHaveAttribute("height", "80");
    expect(canvas.style.width).toBe("100%");
    expect(parseFloat(canvas.parentElement!.style.width)).toBeCloseTo(100 * scale);
    const size = Number(corner.getAttribute("width"));
    expect(size * scale).toBeCloseTo(8);
    expect(Number(corner.getAttribute("x")) + size / 2).toBeCloseTo(50);
    expect(Number(corner.getAttribute("y")) + size / 2).toBeCloseTo(40);
    vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue(new DOMRect(-25, 12, 110, 88));
    fireEvent.pointerDown(canvas, { clientX: 30, clientY: 56 });
    fireEvent.pointerMove(canvas, { clientX: 41, clientY: 67 });
    expect(onChange).not.toHaveBeenCalled();
    expect(Number(corner.getAttribute("x")) + size / 2).toBeCloseTo(60);
    fireEvent.pointerUp(canvas, { clientX: 41, clientY: 67 });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0][0].shapes[0].points).toEqual([[10, 10], [60, 50]]);
    expect(context.drawImage).not.toHaveBeenCalled();
  });

  it("hides both caption types without hiding outlines and clears the pointer guide on leave", async () => {
    const rectangle = { label: "scratch", shape_type: "rectangle", points: [[10, 10], [40, 40]] };
    const suggestion = { label: "dent", shape_type: "rectangle", points: [[50, 40], [75, 65]] };
    const onChange = setup({ imageWidth: 100, imageHeight: 80, shapes: [rectangle] }, vi.fn(), { suggestionShapes: [suggestion] });
    const canvas = await screen.findByLabelText("圖片與標注框") as HTMLCanvasElement;
    canvasBounds(canvas);
    await waitFor(() => expect(canvas.parentElement!.querySelectorAll(".canvas-caption")).toHaveLength(2));
    const overlay = canvas.parentElement!.querySelector(".canvas-outline-layer")!;
    vi.mocked(context.drawImage).mockClear();
    fireEvent.keyDown(canvas, { key: "l" });
    expect(screen.getByRole("button", { name: "顯示標籤" })).toHaveAttribute("aria-pressed", "false");
    expect(canvas.parentElement!.querySelectorAll(".canvas-caption")).toHaveLength(0);
    expect(overlay.querySelector(".canvas-box")).toHaveAttribute("x", "10");
    expect(overlay.querySelector(".canvas-suggestions-layer rect")).toHaveAttribute("x", "50");

    fireEvent.click(screen.getByRole("button", { name: "十字輔助線" }));
    fireEvent.pointerMove(canvas, { clientX: 43, clientY: 35 });
    const guide = overlay.querySelector(".canvas-pointer-guide");
    expect(guide).toHaveAttribute("transform", "translate(43 35)");
    fireEvent.pointerLeave(canvas);
    expect(guide).not.toHaveAttribute("transform");
    expect(context.drawImage).not.toHaveBeenCalled();
    expect(onChange).not.toHaveBeenCalled();
  });

  it("renders crisp screen-space captions for saved and suggested boxes without changing image coordinates", async () => {
    const rectangle = { label: "scratch", shape_type: "rectangle", score: 0.2, points: [[90, 1], [99, 20]] };
    const suggestion = { label: "dent", shape_type: "rectangle", score: 0.55, points: [[20, 30], [40, 50]] };
    const onChange = setup({ imageWidth: 100, imageHeight: 80, shapes: [rectangle] }, vi.fn(), { studio: true, suggestionShapes: [suggestion] });
    const canvas = await studioCanvas();
    const layer = canvas.parentElement!.querySelector(".canvas-caption-layer")!;
    const captions = layer.querySelectorAll<HTMLElement>(".canvas-caption");
    expect(Array.from(captions, (caption) => caption.textContent)).toEqual(["scratch 20%", "dent 55%"]);
    expect(captions[0]).toHaveStyle({ left: "90px", top: "0px", fontSize: "11px" });
    expect(layer).toHaveAttribute("aria-hidden", "true");
    expect(context.fillText).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "放大影像" }));
    expect(parseFloat(captions[0].style.left)).toBeCloseTo(99);
    expect(captions[0]).toHaveStyle({ fontSize: "11px" });
    expect(canvas).toHaveAttribute("width", "100");
    expect(canvas).toHaveAttribute("height", "80");
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "原圖" }));
    expect(canvas.parentElement!.querySelector(".canvas-caption-layer")).toBeNull();
  });

  it("only mounts nearby captions in a dense, panned image", async () => {
    const shapes = Array.from({ length: 201 }, (_, index) => ({
      label: "a", shape_type: "rectangle", points: [[index % 100, 20], [Math.min(index % 100 + 1, 100), 25]],
    }));
    setup({ imageWidth: 100, imageHeight: 80, shapes }, vi.fn(), { studio: true, labels: ["a"] });
    const canvas = await studioCanvas();
    const frame = canvas.closest(".canvas-frame")!;
    vi.spyOn(frame, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 10, 80));
    fireEvent.scroll(frame);
    const first = canvas.parentElement!.querySelectorAll<HTMLElement>(".canvas-caption");
    expect(first.length).toBeGreaterThan(0);
    expect(first.length).toBeLessThan(shapes.length);
    expect(Array.from(first).some((label) => parseFloat(label.style.left) > 50)).toBe(false);
    vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue(new DOMRect(-80, 0, 100, 80));
    fireEvent.scroll(frame);
    const panned = canvas.parentElement!.querySelectorAll<HTMLElement>(".canvas-caption");
    expect(panned.length).toBeGreaterThan(0);
    expect(Array.from(panned).some((label) => parseFloat(label.style.left) < 45)).toBe(false);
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
    Object.defineProperties(canvas.closest(".canvas-frame")!, {
      clientWidth: { value: 124 },
      clientHeight: { value: 104 },
    });
    fireEvent.click(screen.getByRole("button", { name: "選取第 1 個框選" }));
    fireEvent.keyDown(canvas, { key: "z" });
    expect(screen.getByText("4000%")).toBeVisible();
    expect(canvas).toHaveAttribute("width", "100");
    expect(canvas.parentElement).toHaveStyle({ width: "4000px" });
    expect(canvas).toHaveStyle({width:"100%",height:"100%"});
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

  it("ENH-2b discards stale replies after slider changes and navigation, releasing every acquired URL", async () => {
    mockCanvas();
    const pending: Array<(result: {blob: Blob; converted: boolean}) => void> = [];
    const load = vi.spyOn(api,"previewEnhancement").mockImplementation(() => new Promise(resolve=>pending.push(resolve)));
    const url = vi.fn().mockReturnValueOnce("blob:latest").mockReturnValueOnce("blob:third");
    const release = vi.fn();
    vi.stubGlobal("URL", {createObjectURL:url,revokeObjectURL:release});
    const changed = vi.fn();
    const draw = (itemKey: string, offset: number) => {
      const recipe: Recipe = {schema:1,name:"test",steps:[{op:"brightness",enabled:true,params:{offset}}]};
      return <AnnotationCanvas {...{itemKey, imageUrl:"blob:"+itemKey, annotation:{shapes:[]}, labels:["a"], studio:true,
        displayRecipe:{manifest:"m",revision:itemKey,recipe},onChange:changed}} />;
    };
    const {rerender,unmount} = render(draw("a",1));
    await studioCanvas();
    await waitFor(()=>expect(load).toHaveBeenCalledTimes(1));
    rerender(draw("a",2));
    rerender(draw("a",3));
    await waitFor(()=>expect(load).toHaveBeenCalledTimes(2));
    rerender(draw("b",4));
    await waitFor(()=>expect(load).toHaveBeenCalledTimes(3));
    const result = {blob:new Blob(["result"]),converted:true};
    pending[2](result);
    await screen.findByText(/已轉換為 8-bit RGB/);
    const calls = vi.mocked(context.drawImage).mock.calls.length;
    pending[1](result);
    pending[0](result);
    await new Promise(r=>setTimeout(r,20));
    expect(url).toHaveBeenCalledTimes(1);
    expect(context.drawImage).toHaveBeenCalledTimes(calls);
    fireEvent.keyDown(window,{key:"c"});
    expect(release).toHaveBeenCalledWith("blob:latest");
    expect(screen.queryByText(/已轉換為 8-bit RGB/)).toBeNull();
    fireEvent.keyDown(window,{key:"c"});
    await waitFor(()=>expect(load).toHaveBeenCalledTimes(4));
    pending[3](result);
    await screen.findByText(/已轉換為 8-bit RGB/);
    unmount();
    expect(release).toHaveBeenCalledWith("blob:third");
    expect(changed).not.toHaveBeenCalled();
  });

  it("ENH-2c retains original pixels on errors, retries and returns to the original read-only view", async () => {
    const load = vi.spyOn(api,"previewEnhancement").mockRejectedValueOnce(new Error("第 1 步無法處理"))
      .mockResolvedValue({blob:new Blob(["result"]),converted:false});
    const release = vi.fn();
    vi.stubGlobal("URL", {createObjectURL:()=>"blob:enh",revokeObjectURL:release});
    const changed = setup({shapes:[]},vi.fn(),{studio:true,displayRecipe:{manifest:"m",revision:"r",
      recipe:{schema:1,name:"test",steps:[{op:"edges",enabled:true,params:{}}]}}});
    const canvas = await studioCanvas();
    await screen.findByText(/第 1 步無法處理/);
    expect(context.putImageData).not.toHaveBeenCalled();
    const original = vi.mocked(context.drawImage).mock.calls.at(-1)![0];
    fireEvent.click(screen.getByRole("button",{name:"重試強化"}));
    await waitFor(()=>expect(load).toHaveBeenCalledTimes(2));
    await waitFor(()=>expect(vi.mocked(context.drawImage).mock.calls.at(-1)![0]).not.toBe(original));
    fireEvent.click(screen.getByText("輔助"));
    fireEvent.click(screen.getByRole("button",{name:"原圖"}));
    expect(canvas).toHaveAccessibleName("原始影像");
    expect(release).toHaveBeenCalledWith("blob:enh");
    expect(vi.mocked(context.drawImage).mock.calls.at(-1)![0]).toBe(original);
    expect(changed).not.toHaveBeenCalled();
  });

  it("switches to untouched original pixels and enhances only the image beneath annotations", async () => {
    const box = { label: "scratch", shape_type: "rectangle", points: [[10, 10], [40, 40]] };
    const onChange = setup({ shapes: [box] }, vi.fn(), { studio: true });
    const canvas = await studioCanvas();
    fireEvent.click(screen.getByText("輔助"));
    const parent = canvas.parentElement!;
    const enhance = screen.getByRole("button", { name: "強化對比與飽和度" });
    fireEvent.keyDown(window, { key: "c" });
    expect(enhance).toHaveAttribute("aria-pressed", "true");
    expect(context.putImageData).toHaveBeenCalledExactlyOnceWith({ data: new Uint8ClampedArray([0, 34, 115, 255, 255, 201, 122, 255]) }, 0, 0);
    expect(context.drawImage).toHaveBeenLastCalledWith(expect.any(HTMLCanvasElement), 0, 0, 100, 80);
    expect(parent.querySelector(".canvas-box")).toHaveAttribute("width", "30");

    fireEvent.click(screen.getByRole("button", { name: "原圖" }));
    expect(canvas).toHaveAccessibleName("原始影像");
    expect(context.drawImage).toHaveBeenLastCalledWith(expect.any(MockImage), 0, 0, 100, 80);
    expect(context.strokeRect).not.toHaveBeenCalled();
    expect(parent.querySelector(".canvas-outline-layer")).toBeNull();
    expect(screen.getByRole("button", { name: "新增置中框" })).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: "標注結果" }));
    expect(parent.querySelector(".canvas-box")).toHaveAttribute("width", "30");
    expect(context.putImageData).toHaveBeenCalledTimes(1);
    expect(onChange).not.toHaveBeenCalled();
  });
});

describe("BAT-04 paste preview", () => {
  beforeEach(() => { vi.clearAllMocks(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
  const box = { label: "scratch", shape_type: "rectangle", points: [[4, 5], [30, 25]] };
  const poly = { label: "dent", shape_type: "polygon", points: [[5, 2], [48, 3], [20, 28]] };
  const clipboard = { manifestId: "demo", revision: "a".repeat(64), onCopy: vi.fn(),
    snapshot: { manifestId: "demo", width: 50, height: 40, shapes: [box, poly], omittedFields: ["score"] } };
  const button = (name: string) => screen.getByRole("button", { name });
  it("BAT-01B leaves text, IME and unmodified C/V alone, requires a selection or clipboard", async () => {
    setup({ shapes: [box] }, vi.fn(), { studio: true, clipboard });
    const canvas = await studioCanvas();
    expect(fireEvent.keyDown(canvas, { key: "c", ctrlKey: true })).toBe(true);
    fireEvent.click(button("選取第 1 個框選"));
    for (const key of ["c", "v"]) {
      fireEvent.keyDown(screen.getByLabelText("搜尋框選類別"), { key, ctrlKey: true });
      fireEvent.keyDown(canvas, { key, metaKey: true, isComposing: true });
      fireEvent.keyDown(canvas, { key });
    }
    expect(clipboard.onCopy).not.toHaveBeenCalled();
    expect(screen.queryByLabelText("貼上預覽")).toBeNull();
    expect(button("選取")).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(button("選取第 1 個框選"));
    fireEvent.keyDown(canvas, { key: "c", metaKey: true });
    expect(clipboard.onCopy).toHaveBeenCalledTimes(1);
  });

  it("BAT-04D disables nonuniform scaling even for an axis-aligned OBB", async () => {
    const obb = {...poly,flags:{annotation_obb:true},points:[[5,5],[35,5],[35,20],[5,20]]};
    const changed = setup({shapes:[]},vi.fn(),{studio:true,clipboard:{...clipboard,
      snapshot:{...clipboard.snapshot,height:30,shapes:[obb]}}});
    fireEvent.keyDown(await studioCanvas(),{key:"v",ctrlKey:true});
    expect(button("依寬高比例縮放")).toBeDisabled();
    expect(screen.getByLabelText("貼上預覽")).toHaveTextContent(/旋轉框.*等比/);
    fireEvent.click(button("按原像素"));
    fireEvent.click(button("確認貼上"));
    expect(changed.mock.lastCall![0].shapes).toEqual([obb]);
  });

  it("BAT-04A requires a size choice, previews without edits, cancels and commits one undo step", async () => {
    const onGestureChange = vi.fn();
    const changed = setup({ shapes: [box] }, vi.fn(), { studio: true, clipboard, onGestureChange });
    const canvas = await studioCanvas();
    fireEvent.keyDown(canvas, { key: "v", ctrlKey: true });
    expect(onGestureChange).toHaveBeenLastCalledWith(true);
    expect(screen.getByLabelText("貼上預覽")).toHaveTextContent("score");
    expect(button("確認貼上")).toBeDisabled();
    fireEvent.click(button("依寬高比例縮放"));
    expect(document.querySelectorAll(".paste-outlines > *")).toHaveLength(2);
    expect(fireEvent.keyDown(canvas, { key: "Enter", shiftKey: true })).toBe(false);
    fireEvent.keyDown(canvas, { key: "Escape" });
    expect(onGestureChange).toHaveBeenLastCalledWith(false);
    expect(changed).not.toHaveBeenCalled();
    expect(button("復原")).toBeDisabled();
    fireEvent.keyDown(canvas, { key: "v", metaKey: true });
    fireEvent.click(button("依寬高比例縮放"));
    fireEvent.click(button("確認貼上"));
    expect(changed).toHaveBeenCalledTimes(1);
    expect(changed.mock.lastCall![0].shapes[1].points).toEqual([[8, 10], [60, 50]]);
    expect(screen.getByLabelText("已選物件數量")).toHaveTextContent("已選 2 / 3");
    fireEvent.click(button("復原"));
    expect(changed.mock.lastCall![0].shapes).toEqual([box]);
    fireEvent.click(button("重做"));
    expect(changed.mock.lastCall![0].shapes).toHaveLength(3);
  });

  it("BAT-04A appends a same-size preview with fresh IDs and undoes the entire selection", async () => {
    const source = { ...clipboard.snapshot, width: 100, height: 80 };
    const onOrder = vi.fn();
    const changed = setup({ shapes: [box] }, vi.fn(), {
      studio: true, clipboard: { ...clipboard, snapshot: source }, onDocumentOrderChange: onOrder,
    });
    const canvas = await studioCanvas();
    const original = onOrder.mock.lastCall![0];
    fireEvent.keyDown(canvas, { key: "v", metaKey: true });
    expect(screen.queryByText("依寬高比例縮放")).toBeNull();
    expect(document.querySelectorAll(".paste-outlines > *")).toHaveLength(2);
    fireEvent.keyDown(button("確認貼上"), { key: "Escape" });
    expect(changed).not.toHaveBeenCalled();
    expect(screen.queryByLabelText("貼上預覽")).toBeNull();
    fireEvent.keyDown(canvas, { key: "v", ctrlKey: true });
    fireEvent.click(button("確認貼上"));
    expect(changed.mock.lastCall![0].shapes.map((s: { points: number[][] }) => s.points)).toEqual([box.points, box.points, poly.points]);
    const pasted = onOrder.mock.lastCall![0];
    expect(pasted[0]).toEqual(original[0]);
    expect(new Set(pasted).size).toBe(3);
    expect(screen.getByLabelText("已選物件數量")).toHaveTextContent("已選 2 / 3");
    fireEvent.click(button("復原"));
    expect(onOrder.mock.lastCall![0]).toEqual(original);
    expect(source.shapes).toEqual([box, poly]);
  });

  it("BAT-04C rechecks the revision and locks while a same-size preview is open", async () => {
    mockCanvas();
    const same = { ...clipboard, snapshot: { ...clipboard.snapshot, width: 100, height: 80 } };
    const props = { studio: true, clipboard: same, annotation: { shapes: [] }, imageUrl: "blob:test",
      labels: ["scratch", "dent"], onChange: vi.fn(), itemKey: "image-1" };
    const view = render(<AnnotationCanvas {...props} />);
    await studioCanvas();
    fireEvent.click(button("貼上物件"));
    expect(button("確認貼上")).toBeEnabled();
    view.rerender(<AnnotationCanvas {...props} lockedLabels={new Set(["dent"])} />);
    expect(button("確認貼上")).toBeDisabled();
    expect(screen.getByLabelText("貼上預覽")).toHaveTextContent("鎖定");
    view.rerender(<AnnotationCanvas {...props} clipboard={{ ...same, revision: "b".repeat(64) }} />);
    expect(button("確認貼上")).toBeDisabled();
    expect(screen.getByLabelText("貼上預覽")).toHaveTextContent("變更");
    fireEvent.click(button("取消貼上"));
    expect(props.onChange).not.toHaveBeenCalled();
  });
});

describe("SAM-02 canvas prompts", () => {
  beforeEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });
  const connection = () => ({
    prepare: vi.fn(async () => ({ box: true, points: true, mask_prompt: false, reasons: [] })),
    predict: vi.fn().mockResolvedValue({ x: 20, y: 10, width: 1, height: 1, pixels: new Uint8Array([255]),
      href: "data:image/png;base64,YQ==", color: "#2255aa" }),
    cancel: vi.fn(),
  });

  it("SAM-02A maps scaled displayed coordinates and replays after removing a conflicting point", async () => {
    const sam = connection();
    const onChange = setup({ shapes: [] }, vi.fn(), { studio: true, sam });
    await studioCanvas();
    fireEvent.click(screen.getByRole("button", { name: "SAM 遮罩" }));
    fireEvent.click(await screen.findByRole("button", { name: "前景點" }));
    const layer = screen.getByLabelText("SAM 提示畫布");
    vi.spyOn(layer, "getBoundingClientRect").mockReturnValue(new DOMRect(11, 23, 200, 160));
    const point = (clientX: number, clientY: number) => {
      fireEvent.pointerDown(layer, { clientX, clientY });
      fireEvent.pointerUp(layer, { clientX, clientY });
    };
    point(52, 44);
    const fg = { x: 20, y: 10, kind: "fg" };
    expect(sam.predict).toHaveBeenCalledWith(expect.objectContaining({ points: [fg] }));
    await screen.findByText("候選預覽");
    fireEvent.click(screen.getByRole("button", { name: "背景點" }));
    point(52, 44);
    expect(screen.getByRole("alert")).toHaveTextContent("第 2 點");
    expect(sam.predict).toHaveBeenCalledTimes(1);
    expect(layer.querySelector('[data-invalid="true"]')).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "移除最近一點" }));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    sam.predict.mockRejectedValueOnce(new Error("POINT_CONSTRAINT_VIOLATION"));
    point(61, 76);
    expect(await screen.findByRole("alert")).toHaveTextContent(/移除最近一點/);
    expect(layer.querySelector("image")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "重試提示" }));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(sam.predict).toHaveBeenLastCalledWith(expect.objectContaining({ points: [fg, { x: 25, y: 26, kind: "bg" }] }));
    fireEvent.click(screen.getByRole("button", { name: "移除最近一點" }));
    await waitFor(() => expect(sam.predict).toHaveBeenLastCalledWith(expect.objectContaining({ points: [fg] })));
    expect(onChange).not.toHaveBeenCalled();
  });

  it("SAM-02C retains a painted pixel after a later background prompt conflicts", async () => {
    const sam = connection();
    const onChange = setup({ shapes: [] }, vi.fn(), { studio: true, sam });
    vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue("data:image/png;base64,cGFpbnQ=");
    await studioCanvas();
    fireEvent.click(screen.getByRole("button", { name: "SAM 遮罩" }));
    fireEvent.click(await screen.findByRole("button", { name: "前景點" }));
    const layer = screen.getByLabelText("SAM 提示畫布");
    vi.spyOn(layer, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 100, 80));
    function point(x: number) {
      const event = { clientX: x + .5, clientY: 10.5 };
      fireEvent.pointerDown(layer, event);
      fireEvent.pointerUp(layer, event);
    }
    point(20);
    fireEvent.click(await screen.findByRole("button", { name: "補筆" }));
    fireEvent.change(screen.getByLabelText("SAM 筆徑"), { target: { value: "1" } });
    point(30);
    expect(layer.querySelector("image")).toHaveAttribute("width", "11");
    fireEvent.click(screen.getByRole("button", { name: "背景點" }));
    point(30);
    expect(await screen.findByRole("alert")).toHaveTextContent("第 2 點");
    expect(layer.querySelector("image")).toHaveAttribute("width", "11");
    fireEvent.click(screen.getByRole("button", { name: "移除最近一點" }));
    fireEvent.click(await screen.findByRole("button", { name: "復原筆畫" }));
    expect(layer.querySelector("image")).toHaveAttribute("width", "1");
    expect(onChange).not.toHaveBeenCalled();
  });

  it("SAM-03A Enter accepts exactly once, replaces only the selected second box and undo restores it", async () => {
    const sam = connection();
    const shapes = [0, 16].map((x, i) => ({
      label: "scratch", shape_type: "rectangle", points: [[x + 1, 5], [x + 10, 20]], custom: { i }, group_id: i,
    }));
    const changed = setup({ shapes }, vi.fn(), { studio: true, sam });
    await studioCanvas();
    fireEvent.click(screen.getByRole("button", { name: "選取第 2 個框選" }));
    fireEvent.click(screen.getByRole("button", { name: "SAM 遮罩" }));
    fireEvent.click(await screen.findByRole("button", { name: "框提示" }));
    await screen.findByText("候選預覽");
    expect(changed).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: "Enter" });
    fireEvent.keyDown(window, { key: "Enter" });
    fireEvent.keyDown(window, { key: "Enter", repeat: true });
    await waitFor(() => expect(changed).toHaveBeenCalledTimes(1));
    expect(changed.mock.calls[0][0].shapes).toEqual([shapes[0], { ...shapes[1], shape_type: "mask",
      points: [[20, 10], [20, 10]], mask: expect.any(String) }]);
    fireEvent.click(screen.getByRole("button", { name: "復原" }));
    expect(changed.mock.calls[1][0].shapes).toEqual(shapes);
  });

  it("SAM-01A takes the selected instance's half-open box without changing its sibling", async () => {
    const sam = connection();
    const onChange = setup({ shapes: [0, 16].map(x => ({
      label: "scratch", shape_type: "rectangle", points: [[x + 1.5, 5], [x + 10.1, 20]],
    })) }, vi.fn(), { studio: true, sam });
    await studioCanvas();
    fireEvent.click(screen.getByRole("button", { name: "選取第 2 個框選" }));
    fireEvent.click(screen.getByRole("button", { name: "SAM 遮罩" }));
    fireEvent.click(await screen.findByRole("button", { name: "框提示" }));
    expect(sam.predict).toHaveBeenCalledWith(expect.objectContaining({ roi_xyxy: [17, 5, 27, 20], points: [] }));
    expect(await screen.findByText(/取代第 2 個物件/)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "關閉 SAM" }));
    expect(sam.cancel).toHaveBeenCalledOnce();
    expect(onChange).not.toHaveBeenCalled();
  });
});

describe("GEO-04B object attributes", () => {
  const shape = { label: "scratch", shape_type: "rectangle", points: [[10,10],[40,50]], flags: {checked:true},
    score: 0.33, group_id: 71, description: "before", difficult: false, source: "model",
    attributes: { severity: 2, extra: { tags: ["abc",3] }, reviewed: true } };
  const open = async () => {
    Object.assign(HTMLDialogElement.prototype, {
      showModal(this: HTMLDialogElement) { this.setAttribute("open", ""); },
      close(this: HTMLDialogElement) { this.removeAttribute("open"); },
    });
    const changed = setup({ shapes: [shape] },vi.fn(),{studio:true});
    await studioCanvas();
    fireEvent.click(screen.getByRole("button",{name:"選取第 1 個框選"}));
    fireEvent.click(screen.getByRole("button",{name:"編輯物件屬性"}));
    return { changed, modal: within(screen.getByRole("dialog",{name:"物件屬性"})) };
  };

  it("applies scalar edits only once, protects nested values and undoes all fields together", async () => {
    const {changed,modal} = await open();
    const text = modal.getByLabelText("描述");
    for (const key of ["n","1","Delete","Enter"]) fireEvent.keyDown(text,{key});
    fireEvent.change(text,{target:{value:"after"}});
    fireEvent.click(modal.getByLabelText("難例"));
    fireEvent.change(modal.getByLabelText("severity 的值"),{target:{value:"2.75"}});
    expect(modal.getByText(/"tags"/)).toHaveTextContent("abc");
    expect(modal.queryByLabelText("extra 的值")).toBeNull();
    expect(changed).not.toHaveBeenCalled();
    fireEvent.click(modal.getByRole("button",{name:"套用"}));
    expect(changed).toHaveBeenCalledExactlyOnceWith({shapes:[{...shape,description:"after",difficult:true,
      attributes:{...shape.attributes,severity:2.75}}]});
    fireEvent.click(screen.getByRole("button",{name:"復原"}));
    expect(changed.mock.lastCall![0]).toEqual({shapes:[shape]});
  });

  it("rejects empty, reserved, duplicate and nonfinite scalar fields without writing", async () => {
    const {changed,modal} = await open();
    fireEvent.click(modal.getByRole("button",{name:"新增屬性"}));
    const key = modal.getByLabelText("新屬性名稱 1");
    for (const value of [" ","constructor","__proto__","prototype","extra"," severity "]) {
      fireEvent.change(key,{target:{value}});
      fireEvent.click(modal.getByRole("button",{name:"套用"}));
      expect(modal.getByRole("alert")).toBeVisible();
    }
    fireEvent.change(key,{target:{value:"lot"}});
    fireEvent.change(modal.getByLabelText("severity 的值"),{target:{value:"1e9999"}});
    fireEvent.click(modal.getByRole("button",{name:"套用"}));
    expect(modal.getByRole("alert")).toHaveTextContent("有限數字");
    fireEvent.click(modal.getByRole("button",{name:"取消"}));
    expect(changed).not.toHaveBeenCalled();
  });
});

it("AI-2a keeps stored objects separate when selecting or rejecting a pending candidate", async()=>{
  const manual={label:"scratch",shape_type:"rectangle",points:[[8,8],[40,40]]};
  const select=vi.fn();
  const onChange=setup({shapes:[manual]},vi.fn(),{studio:true,
    suggestionShapes:[{...manual,candidate_id:"c",label:"dent",score:.78}],
    suggestionReview:{active:"c",decisions:{c:"pending"},select}});
  const canvas=await studioCanvas();
  const group=canvas.parentElement!.querySelector('[data-candidate-id="c"]')!;
  expect(group).toHaveAttribute("data-active","true");
  expect(screen.getByText(/待確認 · dent 78%/)).toBeVisible();
  fireEvent.click(group);
  expect(select).toHaveBeenCalledWith("c");
  expect(canvas.parentElement!.querySelectorAll("[data-shape-id]")).toHaveLength(1);
  expect(onChange).not.toHaveBeenCalled();
});
