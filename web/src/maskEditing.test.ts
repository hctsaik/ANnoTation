import { createEditorHistory, redoDocument, replaceShape, undoDocument } from "./editorDocument";
import { describe, expect, it } from "vitest";
import { mergeSamMask, commitMaskStroke, strokeMask, hitMask, maskFromShape, maskPoints } from "./maskEditing";
import type { MaskPatch, Shape } from "./types";

const patch: MaskPatch = { x: 7, y: 6, width: 5, height: 4, png_base64: "payload" };
const shape: Shape = { shape_type: "mask", label: "defect", points: [[7, 6], [11, 9]], mask: patch.png_base64 };
const ring = Uint8Array.of(255,255,255,0,0, 255,0,255,0,0, 255,255,255,0,0, 0,0,0,0,255);

describe("MSK-01A inclusive LabelMe coordinates", () => {
  it("converts without touching the original payload", () => {
    expect(maskFromShape(shape, 12, 10)).toEqual(patch);
    expect(maskPoints(patch)).toEqual(shape.points);
    const one = { ...patch, x: 11, y: 9, width: 1, height: 1 };
    expect(maskPoints(one)).toEqual([[11, 9], [11, 9]]);
    expect(maskFromShape({ ...shape, points: maskPoints(one) }, 12, 10)).toEqual(one);
    expect(hitMask(one, Uint8Array.of(1), 11.99, 9.99)).toBe(true);
  });

  it("rejects oversized patches before allocation", () => {
    expect(maskFromShape({ ...shape, points: [[0, 0], [8192, 8191]] }, 9000, 9000)).toBeNull();
  });

  it.each([
    { points: [[7, 6], [12, 9]] }, { points: [[7, 6], [11, 10]] }, { points: [[7.5, 6], [11, 9]] },
    { points: [[-1, 6], [11, 9]] }, { points: [[11, 9], [7, 6]] }, { points: [[1, 2]] },
    { points: [[0, 0], [1, 2, 3]] },
    { shape_type: "rectangle" }, { mask: null }, { mask: "" },
  ])("rejects unsupported geometry or missing mask %o", (changes) => {
    expect(maskFromShape({ ...shape, ...changes }, 12, 10)).toBeNull();
  });
});

describe("MSK-02C foreground-only selection", () => {
  it("keeps all nine foreground pixels and excludes the hole at any subpixel offset", () => {
    const hits = [];
    for (let y = 0; y < 10; y++) for (let x = 0; x < 12; x++) {
      if (hitMask(patch, ring, x + 0.5, y + 0.5)) hits.push([x, y]);
    }
    expect(hits).toEqual([[7,6], [8,6], [9,6], [7,7], [9,7], [7,8], [8,8], [9,8], [11,9]]);
    expect(hitMask(patch, ring, 8, 7)).toBe(false);
    expect(hitMask(patch, ring, 8.999, 7.999)).toBe(false);
    expect(hitMask(patch, ring, 7, 6)).toBe(true);
    expect(hitMask(patch, ring, 11.99, 9.99)).toBe(true);
  });

  it("avoids row wrapping, invalid coordinates and truncated rasters", () => {
    for (const [x, y] of [[12, 6], [6.99, 7], [7, 10], [7, 5.99], [NaN, 6], [7, Infinity]]) {
      expect(hitMask(patch, ring, x, y)).toBe(false);
    }
    expect(hitMask(patch, ring.subarray(0, 19), 7, 6)).toBe(false);
  });
});

describe("MSK-02A brush, eraser and history", () => {
  const line = [{ x: 0.5, y: 0.5 }, { x: 19.5, y: 0.5 }];
  it("joins distant samples with a round brush clipped at image edges", () => {
    const result = strokeMask(null, 20, 10, line, 3, "paint")!;
    expect(result).toMatchObject({ x: 0, y: 0, width: 20, height: 2 });
    expect([...result.pixels]).toEqual(Array(40).fill(255));
    const dot = strokeMask(null, 20, 10, [{ x: 19.5, y: 9.5 }], 2, "paint")!;
    expect(dot).toMatchObject({ x: 18, y: 8, width: 2, height: 2 });
    expect([...dot.pixels]).toEqual([0, 255, 255, 255]);
    expect(strokeMask(null, 20, 10, line, 256, "paint")?.pixels.length).toEqual(200);
  });

  it("crops after erase and distinguishes identical, cleared and new rasters", () => {
    const first = strokeMask(null, 20, 10, line, 1, "paint")!;
    const second = strokeMask(first, 20, 10, [{ x: 0.5, y: 0.5 }], 1, "erase")!;
    expect(second).toMatchObject({ x: 1, y: 0, width: 19, height: 1 });
    expect([...first.pixels]).toEqual(Array(20).fill(255));
    expect(strokeMask(first, 20, 10, line, 1, "paint")).toBe(first);
    expect(strokeMask(second, 20, 10, line, 1, "erase")).toBeNull();
    expect(strokeMask(first, 20, 10, [{ x: 1, y: 8 }], 2, "erase")).toBe(first);
    const diagonal = strokeMask(second, 20, 10, [{ x: 1.5, y: 0.5 }, { x: 10.5, y: 9.5 }], 1, "paint")!;
    for (let i = 0; i < 10; i++) expect(hitMask(diagonal, diagonal.pixels, i + 1, i)).toBe(true);
  });

  it("commits one entry per stroke, shares untouched masks and keeps the last undo even over budget", () => {
    const original = createEditorHistory({ shapes: [shape, { ...shape }] });
    const id = original.present.shapeIds[1];
    const paint = commitMaskStroke(original, replaceShape(original.present, id, { mask: "paint" }));
    const erase = commitMaskStroke(paint, replaceShape(paint.present, id, { mask: "erase" }));
    expect(erase.past).toHaveLength(2);
    expect(erase.present.annotation.shapes[0]).toBe(shape);
    expect(undoDocument(erase).present).toBe(paint.present);
    expect(undoDocument(undoDocument(erase)).present).toBe(original.present);
    expect(redoDocument(redoDocument(undoDocument(undoDocument(erase)))).present).toBe(erase.present);
    expect(commitMaskStroke(erase, erase.present)).toBe(erase);
    const limited = commitMaskStroke(erase, replaceShape(erase.present, id, { mask: "large" }), 1);
    expect(limited.past).toEqual([erase.present]);
  });

  it("guards brush parameters and oversized sparse strokes before allocating", () => {
    for (const diameter of [0, 257, NaN, 1.5]) expect(() => strokeMask(null, 20, 10, line, diameter, "paint")).toThrow();
    expect(() => strokeMask(null, 20, 10, [{ x: NaN, y: 0 }], 1, "paint")).toThrow();
    expect(() => strokeMask(null, 9000, 9000, [{ x: 0, y: 0 }, { x: 8999, y: 8999 }], 5, "paint")).toThrow();
  });
});

describe("SAM-02C manual stroke precedence", () => {
  const paint = { mode: "paint" as const, diameter: 1, points: [{ x: 1.5, y: 1.5 }] };
  const erase = { mode: "erase" as const, diameter: 1, points: [{ x: 3.5, y: 1.5 }] };
  const raw = { x: 2, y: 1, width: 2, height: 1, pixels: Uint8Array.of(255, 255) };
  it("preserves both manual additions and removals on new predictions and respects the last stroke", () => {
    const revised = mergeSamMask(raw, 8, 6, [paint, erase], []);
    expect(revised).toMatchObject({ x: 1, width: 2 });
    expect([...revised.pixels]).toEqual([255, 255]);
    const updated = { ...raw, width: 3, pixels: Uint8Array.of(255, 255, 255) };
    const next = mergeSamMask(updated, 8, 6, [paint, erase], []);
    expect([...next.pixels]).toEqual([255, 255, 0, 255]);
    const restore = mergeSamMask(updated, 8, 6, [paint, erase, { ...erase, mode: "paint" }], []);
    expect([...restore.pixels]).toEqual([255, 255, 255, 255]);
    expect([...updated.pixels]).toEqual([255, 255, 255]);
  });
  it("checks all original and new prompts after compositing and never mutates the previous candidate", () => {
    const good = mergeSamMask(raw, 8, 6, [paint, erase], [{ x: 3, y: 1, kind: "bg" }]);
    expect(() => mergeSamMask(raw, 8, 6, [paint, erase], [
      { x: 2, y: 1, kind: "fg" }, { x: 1, y: 1, kind: "bg" },
    ])).toThrow(/第 2 點/);
    expect(() => mergeSamMask(raw, 8, 6, [erase], [{ x: 3, y: 1, kind: "fg" }])).toThrow(/第 1 點/);
    expect(() => mergeSamMask(raw, 8, 6, [{ ...erase, diameter: 9 }], [])).toThrow(/空/);
    expect([...good.pixels]).toEqual([255, 255]);
  });
});
