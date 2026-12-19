import { describe, expect, it } from "vitest";
import { boxToRectangle, clampBox, filterItems, rectangleToBox, replaceRectangles, type Box } from "./annotationModel";
import {
  commitDocument, createEditorDocument, createEditorHistory, insertShape,
  redoDocument, removeShape, replaceShape, undoDocument,
} from "./editorDocument";
import { kindOf, translate, validateGeometry, rotateBox, resizeObb } from "./shapeGeometry";
import type { Annotation, Shape } from "./types";

describe("GEO-01A mixed LabelMe shapes", () => {
  const size = { width: 100, height: 80 };
  const a: Shape = { label: "dent", shape_type: "rectangle", points: [[12, 8], [2, 4]], flags: { checked: true } };
  const b: Shape = {
    label: "dent", shape_type: "polygon", points: [[10.25, 5.5], [30, 12], [17.5, 23.75], [9, 18]],
    id: "vendor-id", score: 0.45678, group_id: 0, flags: { uncertain: false },
    attributes: { source: { model: "inspection" } }, mask: null,
  };
  const c: Shape = { label: "other", shape_type: "vendor_curve", points: [[7, 2]], vendor: { knots: [1, 3] } };
  const d: Shape = {
    label: "dent", shape_type: "rectangle", points: [[95, 78], [85, 78], [85, 70], [95, 70]], difficult: true,
  };
  const annotation: Annotation = {
    imagePath: "panel.png", imageWidth: size.width, imageHeight: size.height,
    flags: { verified: false }, custom: { lot: "42" }, shapes: [a, b, c, d],
  };

  it("moves only B by five original pixels, preserving IDs, unknown fields and JSON order", () => {
    const before = JSON.stringify(annotation);
    const doc = createEditorDocument(annotation);
    expect(doc.annotation.shapes.map((shape) => kindOf(shape, size)))
      .toEqual(["rectangle", "polygon", "protected", "rectangle"]);
    const id = doc.shapeIds[1];
    const selected = doc.annotation.shapes[doc.shapeIds.indexOf(id)];
    const moved = translate(selected, 5, 0, size);
    const edited = replaceShape(doc, id, { ...moved, label: "scratch" });
    expect(edited.shapeIds).toBe(doc.shapeIds);
    expect(edited.shapeIds.indexOf(id)).toBe(1);
    for (const index of [0, 2, 3]) expect(edited.annotation.shapes[index]).toBe(annotation.shapes[index]);
    expect(JSON.stringify(annotation)).toBe(before);
    const json = JSON.stringify(edited.annotation);
    for (const shapeId of doc.shapeIds) expect(json).not.toContain(shapeId);
    const reopened = createEditorDocument(JSON.parse(json));
    expect(reopened.annotation).toStrictEqual({
      ...annotation, shapes: [a, {
        ...b, label: "scratch", points: [[15.25, 5.5], [35, 12], [22.5, 23.75], [14, 18]],
      }, c, d],
    });
  });

  it("keeps rectangle corner order and accepts the exact original image boundary", () => {
    expect(translate(a, -2, -4, size)).toStrictEqual({ ...a, points: [[10, 4], [0, 0]] });
    expect(translate(d, 5, 2, size)).toStrictEqual({
      ...d, points: [[100, 80], [90, 80], [90, 72], [100, 72]],
    });
    expect(translate(d, 5.01, 2, size)).toBe(d);
    expect(translate(b, 0, 0, size)).toBe(b);
    expect(translate(b, NaN, 1, size)).toBe(b);
  });

  it("normalizes a legacy closing point only on the moved polygon copy", () => {
    const legacy = { ...b, points: [...b.points, [...b.points[0]]] };
    expect(kindOf(legacy, size)).toBe("polygon");
    expect(translate(legacy, 0, 0, size)).toBe(legacy);
    expect(translate(legacy, 0.125, -0.5, size)).toStrictEqual({
      ...b, points: b.points.map(([x, y]) => [x + 0.125, y - 0.5]),
    });
    expect(legacy.points).toStrictEqual([...b.points, b.points[0]]);
  });

  it("rejects a move if floating-point rounding would collapse distinct corners", () => {
    const narrow = { ...a, points: [[0, 0], [Number.EPSILON, 2]] };
    const thin = { ...b, points: [[0, 0], [Number.EPSILON, 0], [0, 2]] };
    expect(kindOf(narrow, size)).toBe("rectangle");
    expect(kindOf(thin, size)).toBe("polygon");
    expect(translate(narrow, 10, 0, size)).toBe(narrow);
    expect(translate(thin, 10, 0, size)).toBe(thin);
    expect(translate(b, Number.EPSILON, 0, size)).toBe(b);
  });

  it("leaves unsupported, mask-bearing, rotated and invalid imported shapes untouched", () => {
    for (const shape of [
      c, { ...d, shape_type: "rotation" }, { ...a, shape_type: "mask", mask: "encoded" },
      { ...b, mask: "encoded" }, { ...b, mask_patch: { x: 1 } }, { ...b, flags: { annotation_obb: true } },
      { ...d, points: [[1, 2], [4, 1], [5, 5], [2, 6]] }, { ...b, points: [[1, 2], [3, 4]] },
      { ...b, points: [[0, 0], [6, 4], [0, 4], [4, 0]] }, { ...b, points: [[0, 0], [1, 2], [0, 9], [1, 2]] },
      { ...b, points: [[1, 1], [2, 2], [3, 3]] }, { ...b, points: [[0, 0], [3, 1], [5, 1, 2]] },
      { ...a, points: [[1, 0], [Infinity, 4]] }, { ...a, points: [[-1, 0], [5, 5]] },
    ]) {
      expect(kindOf(shape, size)).toBe("protected");
      expect(translate(shape, 1, 1, size)).toBe(shape);
    }
  });
});

describe("GEO-02A GEO-02B GEO-03B polygon validation", () => {
  const size = { width: 100, height: 80 };
  const triangle = [[10, 10], [50, 10], [30, 50]];
  const polygon = (points: number[][]): Shape => ({ shape_type: "polygon", label: "dent", points });

  it("accepts the three-click draft without appending the first point or rounding coordinates", () => {
    for (const points of [
      triangle, triangle.slice().reverse(), [[0, 0], [100, 0], [100, 80], [0, 80]],
      [[0, 0], [0.125, 0], [0, 0.25]],
      [[0, 0], [50, 0], [100, 0], [60.75, 10.5], [0, 80]], // valid midpoint and concavity
    ]) {
      const draft = polygon(points);
      const before = structuredClone(draft);
      expect(validateGeometry(draft, size)).toEqual({ valid: true, kind: "polygon" });
      expect(draft).toStrictEqual(before);
      expect(draft.points).toBe(points);
    }
  });

  it("accepts an explicit closing vertex only when reading an old polygon", () => {
    const legacy = polygon([...triangle, [...triangle[0]]]);
    expect(validateGeometry(legacy, size)).toEqual({ valid: false, reason: expect.stringMatching(/重複/) });
    expect(kindOf(legacy, size)).toBe("polygon");
    expect(legacy.points).toStrictEqual([...triangle, triangle[0]]);
    expect(kindOf(polygon([...legacy.points, triangle[0]]), size)).toBe("protected");
  });

  it.each<[string, number[][], RegExp]>([
    ["empty draft", [], /至少.*三/],
    ["two vertices", triangle.slice(0, 2), /至少.*三/],
    ["adjacent duplicates", [triangle[0], ...triangle], /重複/],
    ["non-adjacent duplicates", [...triangle, triangle[1], [0, 50]], /重複/],
    ["collinear triangle", [[10, 10], [20, 20], [30, 30]], /共線/],
    ["collinear ring", [[0, 5], [50, 5], [60, 5], [70, 5]], /共線/],
    ["bow tie with cancelling signed areas", [[10, 10], [50, 50], [10, 50], [50, 10]], /自交/],
    ["nonzero signed area with crossing closing edge", [[0, 0], [60, 0], [0, 50], [40, 50]], /自交/],
    ["vertex touching a non-neighbouring edge", [[0, 0], [50, 0], [50, 30], [25, 0], [0, 30]], /自交/],
    ["backtracking edge", [[0, 0], [50, 0], [25, 0], [25, 30], [0, 30]], /自交/],
    ["NaN", [[NaN, 0], [50, 0], [0, 50]], /第 1 .*有限/],
    ["positive infinity", [[0, 0], [Infinity, 0], [0, 50]], /第 2 .*有限/],
    ["negative infinity", [[0, 0], [50, 0], [0, -Infinity]], /第 3 .*有限/],
    ["missing y", [[0], [50, 0], [0, 50]], /第 1 .*座標/],
    ["extra dimension", [[0, 0], [50, 0, 2], [0, 50]], /第 2 .*座標/],
    ["left", [[-0.001, 0], [50, 0], [0, 50]], /第 1 .*超出/],
    ["right", [[0, 0], [100.01, 0], [0, 50]], /第 2 .*超出/],
    ["top", [[0, -0.1], [50, 0], [0, 50]], /第 1 .*超出/],
    ["bottom", [[0, 0], [50, 0], [0, 80.1]], /第 3 .*超出/],
  ])("preserves a rejected draft and explains %s", (_, points, reason) => {
    const draft = polygon(points);
    const before = structuredClone(draft);
    expect(validateGeometry(draft, size)).toEqual({ valid: false, reason: expect.stringMatching(reason) });
    expect(kindOf(draft, size)).toBe("protected");
    expect(draft).toStrictEqual(before);
  });

  it("rejects malformed imports without coercing strings, nulls or sparse coordinates", () => {
    for (const bad of [null, true, "2", [null, 1], [false, 1], ["2", 1], Array(2)]) {
      const draft = polygon([bad as number[], ...triangle]);
      expect(validateGeometry(draft, size).valid).toBe(false);
      expect(kindOf(draft, size)).toBe("protected");
    }
    const sparse = triangle.slice();
    delete sparse[1];
    expect(validateGeometry(polygon(sparse), size).valid).toBe(false);
    expect(kindOf(polygon(sparse), size)).toBe("protected");
    for (const width of [0, -1, Infinity, NaN]) {
      expect(validateGeometry(polygon(triangle), { ...size, width }).valid).toBe(false);
    }
  });

  it("uses the existing rectangle rules and protects masks, rotation flags and foreign shapes", () => {
    const rect = { ...polygon([[5, 5], [90, 75]]), shape_type: "rectangle" };
    expect(validateGeometry(rect, size)).toEqual({ valid: true, kind: "rectangle" });
    for (const shape of [
      { ...rect, points: [[5, 5], [5, 25]] }, { ...rect, shape_type: "vendor_curve" },
      { ...polygon(triangle), mask: "encoded" }, { ...polygon(triangle), mask_patch: {} },
      { ...polygon(triangle), flags: { annotation_obb: true } },
    ]) expect(validateGeometry(shape, size).valid).toBe(false);
  });
});

describe("editor document", () => {
  const a: Shape = { label: "dent", shape_type: "rectangle", points: [[1, 2], [6, 7]] };
  const b: Shape = { label: "other", shape_type: "vendor_curve", points: [[9, 3]], vendor: { type: "arc" } };
  const c: Shape = {
    label: "dent", shape_type: "rectangle", points: [[10.5, 12], [16.5, 17]],
    score: 0.72, group_id: 0, flags: { verified: false }, id: "external-id", custom: { source: ["model"] },
  };
  const annotation: Annotation = { imagePath: "sample.png", metadata: { lot: "42" }, shapes: [a, b, c] };

  it("restores complete document snapshots and preserves old branches without reconstructing shapes", () => {
    const start = createEditorHistory(annotation);
    const [aId, bId] = start.present.shapeIds;
    const inserted = insertShape(start.present, { shape_type: "point", label: "tip", points: [[4, 5]] }, bId);
    const next = commitDocument(start, inserted);
    const removed = commitDocument(next, removeShape(inserted, aId));
    const undone = undoDocument(removed);
    expect(undone.present).toBe(inserted);
    expect(undone.present.annotation.shapes[2]).toBe(b);
    expect(undoDocument(undone).present).toBe(start.present);
    expect(commitDocument(undone, undone.present)).toBe(undone);
    const branch = commitDocument(undone, replaceShape(inserted, aId, { label: "scratch" }));
    expect(redoDocument(branch)).toBe(branch);
    expect(redoDocument(undone).present).toBe(removed.present);
    expect(removed.present.annotation.shapes).toEqual([inserted.annotation.shapes[1], b, c]);
    expect(undoDocument(start)).toBe(start);
  });

  it("round-trips interleaved shapes with only the second rectangle moved one image pixel", () => {
    const original = JSON.stringify(annotation);
    const doc = createEditorDocument(annotation);
    expect(new Set(doc.shapeIds).size).toBe(3);
    const points = c.points.map(([x, y]) => [x + 1, y]);
    const moved = replaceShape(doc, doc.shapeIds[2], { points });
    expect(moved.shapeIds).toBe(doc.shapeIds);
    expect(moved.annotation.shapes[0]).toBe(a);
    expect(moved.annotation.shapes[1]).toBe(b);
    expect(moved.annotation.shapes[2].custom).toBe(c.custom);
    expect(JSON.stringify(doc.annotation)).toBe(original);
    const reopened = createEditorDocument(JSON.parse(JSON.stringify(moved.annotation)));
    expect(reopened.annotation).toStrictEqual({
      ...annotation, shapes: [a, b, { ...c, points: [[11.5, 12], [17.5, 17]] }],
    });
    expect(reopened.shapeIds.some((id) => doc.shapeIds.includes(id))).toBe(false);
  });

  it("keeps inserted and surviving shapes paired to their IDs when their indices change", () => {
    const doc = createEditorDocument(annotation);
    const [aId, bId, cId] = doc.shapeIds;
    const inserted = insertShape(doc, { ...a }, bId);
    const newId = inserted.shapeIds[1];
    expect(newId).toBeTruthy();
    expect(doc.shapeIds).not.toContain(newId);
    expect(inserted.shapeIds).toEqual([aId, newId, bId, cId]);
    expect(inserted.annotation.shapes).toEqual([a, a, b, c]);
    const removed = removeShape(inserted, aId);
    const edited = replaceShape(removed, newId, { label: "scratch" });
    expect(edited.shapeIds).toEqual([newId, bId, cId]);
    expect(edited.annotation.shapes).toEqual([{ ...a, label: "scratch" }, b, c]);
    expect(edited.annotation.shapes[2]).toBe(c);
    expect(inserted.annotation.shapes).toEqual([a, a, b, c]);
    expect(doc.shapeIds).toEqual([aId, bId, cId]);
    expect(doc.annotation.shapes).toEqual([a, b, c]);
  });

  it("appends to an empty document and ignores stale IDs after removal", () => {
    const empty = createEditorDocument({ shapes: [] });
    const first = insertShape(empty, a);
    const removed = removeShape(first, first.shapeIds[0]);
    expect(removed).toEqual(empty);
    const next = insertShape(removed, c);
    const stale = first.shapeIds[0];
    expect(next.shapeIds[0]).not.toBe(stale);
    expect(replaceShape(next, stale, { label: "wrong" })).toBe(next);
    expect(removeShape(next, stale)).toBe(next);
    expect(insertShape(next, b, stale)).toBe(next);
    expect(next.annotation.shapes).toEqual([c]);
  });
});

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

  it("retains imported rectangles the canvas cannot edit when another box changes", () => {
    const malformed: Shape = { shape_type: "rectangle", label: "legacy", points: [[0, 0], [5, 0], [4, 5], [0, 5]], flags: { keep: true } };
    const valid: Shape = { shape_type: "rectangle", label: "defect", points: [[1, 1], [8, 8]] };
    const source: Annotation = { shapes: [malformed, valid] };
    const updated = replaceRectangles(source, [{ ...rectangleToBox(valid)!, x: 2 }]);
    expect(updated.shapes).toHaveLength(2);
    expect(updated.shapes[0]).toBe(malformed);
    expect(updated.shapes[1].points).toEqual([[2, 1], [9, 8]]);
    expect(replaceRectangles({ shapes: [malformed] }, []).shapes).toEqual([malformed]);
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

it("REV-01B REV-03A filters all six states once even for verified negatives", () => {
  const states = ["unlabeled", "labeled", "negative", "needs_review", "verified", "excluded"] as const;
  const rows = states.map(work_state => ({
    name: work_state + ".png", work_state, has_annotation: ["labeled", "negative", "verified"].includes(work_state),
    review_negative: work_state === "negative" || work_state === "verified",
  }));
  expect(states.flatMap(state => filterItems(rows, "", state))).toEqual(rows);
  expect(filterItems(rows, "", "negative")).toEqual([rows[2]]);
  expect(filterItems(rows, "", "verified")).toEqual([rows[4]]);
  expect(filterItems(rows, "negative", "verified")).toEqual([]);
  expect(filterItems([{ name: "old", has_annotation: true }], "", "verified")).toEqual([]);
});

describe("GEO-04A oriented boxes", () => {
  const size = { width: 100, height: 80 };
  const rect: Shape = { label: "dent", shape_type: "rectangle", points: [[70,50],[30,30]],
    flags: { verified: true }, score: 0.71, vendor: { id: "A" } };
  it("rotates clockwise 30 degrees, reconstructs the first axis and resizes about the opposite corner", () => {
    const angle = Math.PI / 6;
    const obb = rotateBox(rect, angle, size);
    expect(obb).toEqual({ ...rect, shape_type: "polygon", points: expect.any(Array),
      flags: { verified: true, annotation_obb: true } });
    expect(kindOf(obb, size)).toBe("obb");
    const [a,b,c] = obb.points;
    expect((a[0]+c[0])/2).toBeCloseTo(50,10);
    expect((a[1]+c[1])/2).toBeCloseTo(40,10);
    expect(Math.atan2(b[1]-a[1], b[0]-a[0])).toBeCloseTo(angle,10);
    const larger = resizeObb(JSON.parse(JSON.stringify(obb)), 2,
      [c[0]+4*Math.cos(angle)-3*Math.sin(angle),c[1]+4*Math.sin(angle)+3*Math.cos(angle)], size);
    expect(larger.points[0]).toEqual(a);
    expect(kindOf(larger,size)).toBe("obb");
    const [u,v,w] = larger.points;
    expect(Math.hypot(v[0]-u[0],v[1]-u[1])).toBeCloseTo(44,10);
    expect(Math.hypot(w[0]-v[0],w[1]-v[1])).toBeCloseTo(23,10);
    expect(Math.atan2(v[1]-u[1],v[0]-u[0])).toBeCloseTo(angle,10);
    expect(rotateBox(larger,-angle,size).points[0][1]).toBeCloseTo(rotateBox(larger,-angle,size).points[1][1],10);
    expect(rect.flags).toEqual({ verified: true });
  });

  it("rejects invalid flags, winding, crossed axes, skew, repeated and out-of-bounds corners without clamping", () => {
    const quad = { ...rect, shape_type: "polygon", points: [[10,10],[60,10],[60,40],[10,40]] };
    const obb = { ...quad, flags: { annotation_obb: true } };
    expect(kindOf(quad,size)).toBe("polygon");
    expect(rotateBox(quad,1,size)).toBe(quad);
    expect(kindOf({ ...rect, flags: obb.flags },size)).toBe("protected");
    for (const points of [quad.points.slice().reverse(), [...quad.points,quad.points[0]],
      [[10,10],[60,10],[60.01,40],[10,40]], [[10,10],[60,10],[60.01,40],[10.01,40]],
      [[10,10],[10,10],[60,40],[10,40]]]) expect(kindOf({ ...obb,points },size)).toBe("protected");
    for (const to of [[101,50],[2,45],[NaN,30],[10,10]]) expect(resizeObb(obb,2,to,size)).toBe(obb);
    expect(rotateBox(obb,NaN,size)).toBe(obb);
    const edge = { ...rect, points:[[0,0],[40,20]] };
    expect(rotateBox(edge,Math.PI/6,size)).toBe(edge);
  });
});

import geometryCases from "./geometryCases.json";
it.each(geometryCases)("GEO-05A validates $kind $points",({kind,points,valid})=>{
  const shape={label:"tip",shape_type:kind,points};
  expect(kindOf(shape,{width:32,height:24})).toBe(valid ? kind : "protected");
});
