import { describe, expect, it } from "vitest";
import { boxToRectangle, clampBox, filterItems, rectangleToBox, replaceRectangles, type Box } from "./annotationModel";
import type { Annotation, Shape } from "./types";

describe("annotation geometry and shape preservation", () => {
  it("converts rectangle corners into a normalized editable box", () => {
    const source = { shape_type: "rectangle", label: "dent", points: [[18, 22], [4, 6]] };
    expect(rectangleToBox(source)).toEqual({ x: 4, y: 6, width: 14, height: 16, label: "dent", score: undefined, source });
  });

  it("reads and preserves native X-AnyLabeling four-corner rectangles when edited", () => {
    const source = { shape_type: "rectangle", label: "dent", points: [[4, 6], [18, 6], [18, 22], [4, 22]],
      score: 0.84, attributes: { difficult: true }, flags: { surface: true } };
    const box = rectangleToBox(source)!;
    expect(box).toMatchObject({ x: 4, y: 6, width: 14, height: 16, label: "dent", score: 0.84 });
    expect(boxToRectangle({ ...box, y: 7, height: 11 })).toMatchObject({
      ...source, points: [[4, 7], [18, 7], [18, 18], [4, 18]],
    });
  });

  it("rejects incomplete, repeated or nonrectangular corner sets", () => {
    for (const points of [
      [[4, 6], [18, 6], [18, 22]],
      [[4, 6], [18, 6], [18, 22], [18, 22]],
      [[4, 6], [18, 6], [18, 22], [5, 22]],
      [[4, 6], [18, 6], [18, Infinity], [4, 22]],
    ]) {
      expect(rectangleToBox({ shape_type: "rectangle", label: "dent", points })).toBeNull();
    }
  });

  it("preserves the prediction provenance and custom metadata when a box is edited", () => {
    const shape = { shape_type: "rectangle", label: "dent", points: [[2, 4], [8, 12]], score: .8,
      annotation_source: { provider: "python", predicted_label: "defect" }, flags: { reviewed: true }, description: "operator note" };
    const box = rectangleToBox(shape)!;
    const updated = boxToRectangle({ ...box, x: 3, label: "scratch" });
    expect(updated).toMatchObject({ ...shape, points: [[3, 4], [9, 12]], label: "scratch" });
  });

  it("preserves non-rectangle shapes and their order when rectangles are edited", () => {
    const polygon: Shape = { shape_type: "polygon", label: "region", points: [[0, 0], [5, 0], [5, 5]] };
    const point: Shape = { shape_type: "point", label: "landmark", points: [[2, 3]] };
    const annotation: Annotation = {
      version: "2.4.0",
      shapes: [boxToRectangle({ x: 1, y: 1, width: 5, height: 7, label: "old" }), polygon, point],
    };
    const updated = replaceRectangles(annotation, [{ x: 2, y: 3, width: 6, height: 8, label: "new" }]);
    expect(updated.shapes.map((shape) => shape.shape_type)).toEqual(["rectangle", "polygon", "point"]);
    expect(updated.shapes[1]).toBe(polygon);
    expect(updated.shapes[2]).toBe(point);
    expect(rectangleToBox(updated.shapes[0])).toMatchObject({ x: 2, y: 3, width: 6, height: 8, label: "new" });
  });

  it("appends newly drawn rectangles without changing existing polygon order", () => {
    const polygon: Shape = { shape_type: "polygon", label: "region", points: [[0, 0], [5, 0], [5, 5]] };
    const annotation: Annotation = { shapes: [polygon] };
    expect(replaceRectangles(annotation, [{ x: 1, y: 2, width: 3, height: 4, label: "scratch" }]).shapes[0]).toBe(polygon);
  });

  it("clamps boxes to image dimensions and filters items by status and name", () => {
    const box: Box = { x: -4, y: 8, width: 20, height: 14, label: "scratch" };
    expect(clampBox(box, 10, 12)).toMatchObject({ x: 0, y: 8, width: 10, height: 4 });
    const items = [
      { name: "panel-a.png", has_annotation: true, has_classification: true },
      { name: "panel-b.png", has_annotation: false, has_classification: false },
    ];
    expect(filterItems(items, "PANEL", "pending").map((item) => item.name)).toEqual(["panel-b.png"]);
    expect(filterItems(items, "", "classified").map((item) => item.name)).toEqual(["panel-a.png"]);
    expect(filterItems([
      { name: "low.png", max_conf: 0.34 },
      { name: "high.png", max_conf: 0.78 },
    ], "", "all", "all", "low").map((item) => item.name)).toEqual(["low.png"]);
  });
});
