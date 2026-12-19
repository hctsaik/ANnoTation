import { describe, expect, it } from "vitest";
import { copyVectors, documentEditBlock, editBatch, planPaste, pruneSelection, singleSelection, toggleSelection, translateBatch, type PasteTarget } from "./batchEditing";
import { createEditorDocument, insertShape, removeShape, reorderShapes, replaceShape, type EditorDocument } from "./editorDocument";
import { kindOf } from "./shapeGeometry";

const pasteContext = {
  manifestId: "demo", itemKey: "destination", revision: "a".repeat(64),
  labels: ["dent", "scratch"], lockedLabels: new Set<string>(), isVisibleLabel: () => true,
};

describe("BAT-04C paste validation", () => {
  const box = { label: "dent", shape_type: "rectangle", points: [[1, 1], [5, 5]] };
  const poly = { label: "scratch", shape_type: "polygon", points: [[8, 10], [20, 5], [12, 15]] };
  const snapshot = { manifestId: "demo", width: 20, height: 16, shapes: [box, poly] };
  const document = createEditorDocument({ shapes: [box], flags: { reviewed: true } });
  const target: PasteTarget = { ...pasteContext, width: 40, height: 32, document };

  function refused(plan: ReturnType<typeof planPaste>, reason: RegExp) {
    expect(plan.shapes).toEqual([]);
    expect(plan.reason).toMatch(reason);
  }

  it.each([{ shape_type: "mask" }, { mask: "pixels" }, { mask_patch: { width: 3 } }])(
    "rejects single and mixed masks before stripping fields (%j)", extra => {
      const mask = { ...box, ...extra };
      for (const shapes of [[mask], [box, mask, poly]]) {
        refused(planPaste({ ...snapshot, shapes }, target, "original"), /遮罩/);
      }
    });

  it("rejects the whole input when a later object is unsupported or invalid in the source", () => {
    for (const invalid of [
      { ...poly, shape_type: "linestrip" }, { ...poly, flags: { annotation_obb: true } },
      { ...poly, points: [[1, 1], [9, 9], [1, 9], [9, 1]] },
      { ...box, points: [[0, 0], [21, 10]] }, { ...box, points: [[3, 1], [3, 4]] },
      { ...box, points: [[0, 0], [NaN, 1]] }, { ...box, points: [[0], [1, 1]] },
    ]) {
      const input = { ...snapshot, shapes: [box, invalid] };
      const before = structuredClone({ input, document });
      refused(planPaste(input, target, "original"), /第 2 個物件/);
      expect({ input, document }).toStrictEqual(before);
    }
  });

  it("rejects an out-of-bounds original but permits a valid scale and checks scaled geometry again", () => {
    const smaller = { ...target, width: 10, height: 8 };
    refused(planPaste(snapshot, smaller, "original"), /第 2 個物件.*超出/);
    const scaled = planPaste(snapshot, smaller, "scale");
    expect(scaled.reason).toBeNull();
    expect(scaled.shapes[1].points).toEqual([[4, 5], [10, 2.5], [6, 7.5]]);
    const thin = { ...box, points: [[0, 0], [Number.MIN_VALUE, 2]] };
    refused(planPaste({ ...snapshot, shapes: [box, thin] }, smaller, "scale"), /第 2 個物件.*矩形/);
  });

  it("requires an active workspace, a nonempty snapshot and valid pixel dimensions on both images", () => {
    refused(planPaste({ ...snapshot, shapes: [] }, target, "original"), /物件/);
    refused(planPaste(snapshot, { ...target, manifestId: "other" }, "scale"), /工作區/);
    refused(planPaste({ ...snapshot, manifestId: "" }, { ...target, manifestId: "" }, "original"), /工作區/);
    for (const size of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      for (const axis of ["width", "height"]) {
        refused(planPaste({ ...snapshot, [axis]: size }, target, "original"), /尺寸/);
        refused(planPaste(snapshot, { ...target, [axis]: size }, "scale"), /尺寸/);
      }
    }
  });

  it("BAT-02B rechecks all labels against current availability, locks and solo visibility", () => {
    expect(planPaste(snapshot, target, "original").shapes).toHaveLength(2);
    const locked = { ...target, lockedLabels: new Set(["scratch"]) };
    refused(planPaste(snapshot, locked, "original", target), /scratch.*鎖定/);
    refused(planPaste(snapshot, { ...target, labels: ["dent"] }, "original", target), /scratch.*類別|類別.*scratch/);
    refused(planPaste(snapshot, { ...target, isVisibleLabel: label => label === "dent" }, "original", target), /scratch.*隱藏/);
    expect(planPaste(snapshot, target, "original", target).reason).toBeNull();
  });

  it("checks the item, saved revision, immutable draft and dimensions against the preview", () => {
    const preview = planPaste(snapshot, target, "scale");
    expect(preview.reason).toBeNull();
    const changed = replaceShape(document, document.shapeIds[0], { description: "edited" });
    expect(changed.shapeIds).toBe(document.shapeIds);
    for (const update of [{ revision: "b".repeat(64) }, { document: changed }, { itemKey: "other" }, { width: 41 }, { height: 33 }]) {
      refused(planPaste(snapshot, { ...target, ...update }, "scale", target), /已變更/);
    }
    expect(planPaste(snapshot, { ...target }, "scale", target)).toStrictEqual(preview);
  });

  it("requires a revision usable by the annotation save API", () => {
    for (const revision of ["", "unknown", "a".repeat(63), "z".repeat(64)]) {
      refused(planPaste(snapshot, { ...target, revision }, "original"), /版本/);
    }
  });

  it("accepts 10,000 total shapes, rejects 10,001 and counts protected target shapes", () => {
    const existing = createEditorDocument({ shapes: [...Array(9997).fill(box), { ...box, shape_type: "mask" }] });
    const atLimit = planPaste(snapshot, { ...target, document: existing }, "original");
    expect(atLimit.reason).toBeNull();
    expect(existing.annotation.shapes.length + atLimit.shapes.length).toBe(10_000);
    const extra = insertShape(existing, box);
    refused(planPaste(snapshot, { ...target, document: extra }, "original"), /10,000/);
    expect(extra.annotation.shapes).toHaveLength(9999);
    expect(extra.shapeIds).toHaveLength(9999);
  });
});

describe("BAT-04B cross-image paste plan", () => {
  const box = { label: "dent", shape_type: "rectangle", points: [[20, 40], [120.25, 109.5]],
    group_id: 7, description: "outer", difficult: false };
  const poly = { label: "scratch", shape_type: "polygon", points: [[40, 10], [90.5, 44.25], [80, 60]], group_id: 7 };
  const snapshot = { manifestId: "demo", width: 320, height: 240, shapes: [box, poly] };
  const target = { ...pasteContext, width: 640, height: 360, document: createEditorDocument({
    shapes: [1, 3, 7].map(group_id => ({ ...box, group_id })), flags: { verified: true },
  }) };

  it("scales every point independently without rounding or editing either document", () => {
    const before = structuredClone({ snapshot, document: target.document });
    const plan = planPaste(snapshot, target, "scale");
    expect(plan.shapes).toStrictEqual([
      { ...box, group_id: 2, points: [[40, 60], [240.5, 164.25]] },
      { ...poly, group_id: 2, points: [[80, 15], [181, 66.375], [160, 90]] },
    ]);
    expect(plan.omittedFields).toEqual([]);
    expect({ snapshot, document: target.document }).toStrictEqual(before);
  });

  it("maps exact edges without floating-point overshoot and only removes a legacy closing point on the copy", () => {
    const ring = { ...poly, points: [[0, 0], [11, 0], [11, 11], [1.75, 5.125], [0, 0]] };
    const source = { ...snapshot, width: 11, height: 11, shapes: [ring] };
    const plan = planPaste(source, { ...target, width: 25, height: 25 }, "scale");
    expect(plan.shapes[0].points).toStrictEqual([[0, 0], [25, 0], [25, 25], [1.75 * (25 / 11), 5.125 * (25 / 11)]]);
    expect(ring.points).toHaveLength(5);
  });

  it("keeps original pixels, allocating distinct groups including group zero while leaving ungrouped shapes alone", () => {
    const plain = { label: "dent", shape_type: "rectangle", points: [[1, 2], [4, 6]] };
    const input = { ...snapshot, shapes: [box, { ...box, group_id: 0 }, { ...poly, group_id: 0 }, poly,
      { ...box, group_id: null }, plain] };
    const plan = planPaste(input, target, "original");
    expect(plan.shapes.map(shape => shape.group_id)).toEqual([2, 4, 4, 2, null, undefined]);
    expect(plan.shapes.map(shape => shape.points)).toStrictEqual(input.shapes.map(shape => shape.points));
    expect(plan.shapes[0].points[0]).not.toBe(box.points[0]);
    expect(planPaste(input, { ...target, width: 320, height: 240 }, "scale").shapes).toStrictEqual(plan.shapes);
  });

  it("drops prediction, review, IDs, flags and unknown fields, keeping only portable user attributes", () => {
    const source = { ...box, id: "vendor-5", score: .87, confidence: .92, annotation_source: { model_name: "detect" },
      review_status: "approved", flags: { verified: true }, imagePath: "private.png", vendor: "opaque",
      attributes: { surface: "left", visible: false, count: 0, depth: .125, modelName: "model", review_status: "ok",
        confidence: .99, shape_id: 53, score: .8, source: "model", nested: { details: 1 }, constructor: "ignored", "": 9,
        invalid: Number.NaN, range: [1, 2], ["__proto__"]: "ignored", prototype: true } };
    const doc = createEditorDocument({ shapes: [source, poly] });
    const copied = copyVectors("demo", snapshot, doc, new Set(doc.shapeIds), new Set()).snapshot!;
    const input = structuredClone(copied);
    for (const vectors of [copied, { ...snapshot, shapes: [source, poly] }]) {
      const plan = planPaste(vectors, target, "original");
      expect(plan.shapes[0]).toStrictEqual({ ...box, group_id: 2,
        attributes: { surface: "left", visible: false, count: 0, depth: .125 } });
      expect(plan.shapes[0].attributes).not.toBe(source.attributes);
      expect(plan.omittedFields).toEqual(expect.arrayContaining(["score", "confidence", "annotation_source", "review_status",
        "id", "flags", "imagePath", "vendor", "attributes.modelName", "attributes.nested"]));
      expect(JSON.stringify(plan)).not.toContain("private.png");
    }
    expect(copied).toStrictEqual(input);
  });

  it("allocates a fresh group on each paste without consuming group numbers for previews", () => {
    const first = planPaste(snapshot, target, "original");
    expect(planPaste(snapshot, target, "original")).toStrictEqual(first);
    const document = first.shapes.reduce((doc, shape) => insertShape(doc, shape), target.document);
    const second = planPaste(snapshot, { ...target, document }, "original");
    expect(first.shapes.map(shape => shape.group_id)).toEqual([2, 2]);
    expect(second.shapes.map(shape => shape.group_id)).toEqual([4, 4]);
    expect(document.annotation.shapes.slice(0, 3)).toStrictEqual(target.document.annotation.shapes);
  });
});

describe("BAT-04A workspace vector snapshot", () => {
  const size = { width: 40, height: 30 };
  const box = { label: "dent", shape_type: "rectangle", points: [[3, 4], [20, 12]], group_id: 0 };
  const poly = { label: "scratch", shape_type: "polygon", points: [[10, 10], [25, 25], [20, 10]],
    group_id: 0, difficult: true, description: "top", attributes: { side: "A", details: { lot: 3 } } };
  const locks = new Set<string>();

  it("deep copies selected geometry in source order without image data, source paths or editor IDs", () => {
    const region = structuredClone(poly);
    const input = { shapes: [structuredClone(box), { ...box, mask: "pixels" }, region],
      imageData: "image-bytes", imagePath: "/private/source.png" };
    const doc = createEditorDocument(input);
    const [a, , b] = doc.shapeIds;
    const result = copyVectors("demo", size, doc, new Set([b, a]), locks);
    expect(result.reason).toBeNull();
    const snapshot = result.snapshot!;
    expect(snapshot).toStrictEqual({ manifestId: "demo", ...size, shapes: [box, poly] });
    input.shapes[0].points[0][0] = 900;
    region.attributes.details.lot = 91;
    expect(snapshot.shapes).toStrictEqual([box, poly]);
    expect(snapshot.shapes[0].points).not.toBe(input.shapes[0].points);
  });

  it.each([{ shape_type: "mask" }, { mask: "encoded" }, { mask_patch: { x: 2 } }])(
    "BAT-04C refuses mask alone or mixed with vectors without a partial result (%j)", extra => {
      const doc = createEditorDocument({ shapes: [box, { ...box, ...extra }] });
      for (const ids of [[doc.shapeIds[1]], doc.shapeIds]) {
        expect(copyVectors("demo", size, doc, new Set(ids), locks)).toEqual({ snapshot: null, reason: expect.stringContaining("遮罩") });
      }
    });

  it("BAT-04C rejects stale IDs, locked labels, protected geometry and unknown source dimensions", () => {
    const doc = createEditorDocument({ shapes: [box, poly] });
    const both = new Set(doc.shapeIds);
    for (const result of [
      copyVectors("demo", size, doc, new Set([...both, "stale"]), locks),
      copyVectors("demo", size, doc, both, new Set(["scratch"])),
      copyVectors("demo", size, replaceShape(doc, doc.shapeIds[1], { shape_type: "legacy" }), both, locks),
      copyVectors("demo", { ...size, height: 0 }, doc, both, locks),
    ]) {
      expect(result.snapshot).toBeNull();
      expect(result.reason).toBeTruthy();
    }
  });
});

describe("BAT-03B common movement bounds", () => {
  const policy = { lockedLabels: new Set<string>(), isVisibleLabel: () => true, dimensions: { width: 100, height: 80 } };
  const a = { label: "dent", shape_type: "rectangle", points: [[31, 40], [31, 6], [4, 6], [4, 40]], score: .78 };
  const b = { label: "scratch", shape_type: "polygon", points: [[55, 45], [95, 50], [68, 77]],
    group_id: 2, source: "custom", attributes: { camera: "left" } };
  const c = { ...a, points: [[0, 0], [100, 80]] };
  const doc = createEditorDocument({ shapes: [a, c, b], flags: { inspected: true } });
  const [first, , third] = doc.shapeIds;
  const ids = new Set([third, first]);

  it.each([
    [12, 0, 5, 0], [-10, 0, -4, 0], [0, -10, 0, -6], [0, 12, 0, 3],
    [9, -13, 5, -6], [-14, 8, -4, 3], [.25, -1.5, .25, -1.5], [12, 1.25, 5, 1.25],
  ])("limits (%s, %s) to (%s, %s) for every vertex without moving C", (dx, dy, x, y) => {
    const before = JSON.stringify(doc);
    const result = translateBatch(doc, ids, dx, dy, policy);
    expect(result.reason).toBeNull();
    expect(result.document.shapeIds).toBe(doc.shapeIds);
    const moved = (shape: typeof a | typeof b) => ({ ...shape, points: shape.points.map(([px, py]) => [px + x, py + y]) });
    expect(result.document.annotation).toStrictEqual({ ...doc.annotation, shapes: [moved(a), c, moved(b)] });
    expect(result.document.annotation.shapes[1]).toBe(c);
    expect(JSON.stringify(doc)).toBe(before);
  });

  it("slides along a contacted edge, returning the same document when no motion is possible", () => {
    const edge = translateBatch(doc, ids, 12, 0, policy).document;
    expect(translateBatch(edge, ids, 1, 0, policy)).toEqual({ document: edge, reason: null });
    expect(translateBatch(edge, ids, 1, 0, policy).document).toBe(edge);
    expect(translateBatch(edge, ids, 9, 8, policy).document.annotation.shapes[2].points)
      .toEqual([[60, 48], [100, 53], [73, 80]]);
    expect(translateBatch(doc, ids, 0, 0, policy).document).toBe(doc);
    expect(translateBatch(doc, new Set(), 2, 0, policy).document).toBe(doc);
  });

  it("rejects the entire move for an invalid delta, stale member, protected, hidden or locked shape", () => {
    const masked = replaceShape(doc, third, { mask: "pixels" });
    for (const result of [
      translateBatch(doc, ids, NaN, 1, policy),
      translateBatch(doc, ids, 1, Infinity, policy),
      translateBatch(doc, new Set([first, "stale"]), 2, 1, policy),
      translateBatch(doc, ids, 2, 1, { ...policy, lockedLabels: new Set(["scratch"]) }),
      translateBatch(doc, ids, 2, 1, { ...policy, isVisibleLabel: label => label !== "scratch" }),
    ]) {
      expect(result.document).toBe(doc);
      expect(result.reason).toBeTruthy();
    }
    expect(translateBatch(masked, ids, 1, 1, policy).document).toBe(masked);
  });

  it("does not partially move A if floating-point rounding collapses B during translation", () => {
    const tiny = replaceShape(doc, third, { shape_type: "rectangle", points: [[0, 1], [Number.EPSILON, 2]] });
    const result = translateBatch(tiny, ids, 10, 0, policy);
    expect(result.document).toBe(tiny);
    expect(result.reason).toBeTruthy();
  });
});

describe("BAT-03A atomic edits by editor ID", () => {
  const a = { id: "shared", label: "dent", shape_type: "rectangle", points: [[3, 4], [21, 39]], score: .78 };
  const b = { ...a, label: "scratch", shape_type: "polygon", points: [[10, 10], [25, 30], [20, 10], [10, 10]],
    source: "custom", attributes: { camera: { index: 3 } }, group_id: 0, flags: { verified: true } };
  const c = { ...a };
  const d = { ...a, mask: "pixels" };
  const doc = createEditorDocument({ shapes: [a, c, b, d], flags: { inspected: true } });
  const [first, other, third, mask] = doc.shapeIds;
  const ids = new Set([third, first]);
  const policy = { lockedLabels: new Set(["locked"]), isVisibleLabel: (label: string) => label !== "hidden",
    dimensions: { width: 100, height: 80 }, labels: ["scratch", "dent", "stain", "locked", "hidden"] };
  const change = { type: "relabel", label: "dent" } as const;
  const remove = { type: "remove" } as const;

  it("edits only label and deletes by ID in source order, sharing untouched shapes", () => {
    const result = editBatch(doc, ids, change, policy);
    expect(result.reason).toBeNull();
    const next = result.document;
    expect(next.shapeIds).toBe(doc.shapeIds);
    expect(next.annotation).toStrictEqual({ ...doc.annotation, shapes: [a, c, { ...b, label: "dent" }, d] });
    expect(next.annotation.shapes[0]).toBe(a);
    expect(next.annotation.shapes[2].points).toBe(b.points);
    expect(editBatch(next, ids, change, policy).document).toBe(next);
    const deleted = editBatch(next, ids, remove, policy).document;
    expect(deleted.shapeIds).toEqual([other, mask]);
    expect(deleted.annotation.shapes[0]).toBe(c);
    expect(deleted.annotation.shapes[1]).toBe(d);
    expect(doc.annotation.shapes).toStrictEqual([a, c, b, d]);
  });

  it("BAT-02B rejects stale, hidden, locked and protected members before changing any of the group", () => {
    for (const action of [change, remove]) {
      for (const result of [
        editBatch(doc, new Set([...ids, mask]), action, policy),
        editBatch(doc, new Set([...ids, "stale"]), action, policy),
        editBatch(doc, ids, action, { ...policy, lockedLabels: new Set(["scratch"]) }),
        editBatch(doc, ids, action, { ...policy, isVisibleLabel: label => label !== "scratch" }),
      ]) {
        expect(result.document).toBe(doc);
        expect(result.reason).toBeTruthy();
      }
      expect(editBatch(doc, new Set(), action, policy).document).toBe(doc);
    }
    for (const label of ["missing", "hidden", "locked", ""]) {
      const result = editBatch(doc, ids, { ...change, label }, policy);
      expect(result.document).toBe(doc);
      expect(result.reason).toBeTruthy();
    }
  });
});

describe("BAT-02B editing policy", () => {
  const box = { label: "dent", shape_type: "rectangle", points: [[1, 4], [9, 18]] };
  const locked = { ...box, label: "scratch" };
  const doc = createEditorDocument({ shapes: [box, locked, { ...box }] });
  const [a, b, c] = doc.shapeIds;
  const policy = { lockedLabels: new Set(["scratch"]), isVisibleLabel: (label: string) => label !== "hidden",
    dimensions: { width: 100, height: 80 } };

  it("checks both sides of edits, including label-only changes and relative layer moves", () => {
    for (const next of [replaceShape(doc, a, { label: "scratch" }), replaceShape(doc, b, { label: "dent" }),
      replaceShape(doc, b, { points: [[6, 4], [9, 17]] }), removeShape(doc, b), reorderShapes(doc, [b, a, c])]) {
      expect(documentEditBlock(doc, next, policy)).toMatch(/scratch.*解鎖/);
      expect(documentEditBlock(next, doc, policy)).toMatch(/scratch.*解鎖/);
    }
    const removed = removeShape(doc, a);
    expect(documentEditBlock(doc, removed, policy)).toBeNull();
    expect(documentEditBlock(removed, doc, policy)).toBeNull();
    expect(documentEditBlock(doc, reorderShapes(doc, [c, b, a]), policy)).toBeNull();
  });

  it("rejects a whole proposed insertion containing a locked or invisible target, mask or protected import", () => {
    const next = insertShape(doc, box);
    for (const invalid of [locked, { ...box, label: "hidden" }, { ...box, mask: "pixels" },
      { ...box, mask_patch: {} }, { ...box, shape_type: "mask" }, { ...box, shape_type: "legacy" }]) {
      const mixed = insertShape(next, invalid);
      expect(documentEditBlock(doc, mixed, policy)).toBeTruthy();
      expect(documentEditBlock(mixed, doc, policy)).toBeTruthy();
    }
    expect(documentEditBlock(doc, next, policy)).toBeNull();
    expect(doc.annotation.shapes).toEqual([box, locked, box]);
  });
});

describe("BAT-01A selection by editor ID", () => {
  const rectangle = { id: "vendor", label: "dent", shape_type: "rectangle", points: [[2, 4], [12, 8]] };
  const polygon = { ...rectangle, shape_type: "polygon", points: [[20, 5], [40, 10], [30, 35]] };
  const shapes = [rectangle, polygon, { ...polygon, mask: "pixels" }, { ...rectangle }];

  function editableIds(doc: EditorDocument) {
    return new Set(doc.shapeIds.filter((_, index) =>
      kindOf(doc.annotation.shapes[index], { width: 100, height: 80 }) !== "protected"));
  }

  it("selects A, adds B and removes A independently despite identical labels and vendor IDs", () => {
    const doc = createEditorDocument({ shapes });
    const [a, b] = doc.shapeIds;
    const editable = editableIds(doc);
    const first = singleSelection(a);
    const both = toggleSelection(first, b, editable);
    const remaining = toggleSelection(both, a, editable);
    const empty = toggleSelection(remaining, b, editable);

    expect(first).toEqual({ ids: new Set([a]), primaryId: a });
    expect(both).toEqual({ ids: new Set([a, b]), primaryId: b });
    expect(remaining).toEqual({ ids: new Set([b]), primaryId: b });
    expect(empty).toEqual({ ids: new Set(), primaryId: null });
    expect(singleSelection(null)).toEqual(empty);
    expect(editable.size).toBe(3);
  });

  it("keeps selection order across sorting and falls back to the most recently selected survivor", () => {
    const doc = createEditorDocument({ shapes });
    const [a, b, protectedId, d] = doc.shapeIds;
    const editable = editableIds(doc);
    const pair = toggleSelection(singleSelection(d), a, editable);
    const all = toggleSelection(pair, b, editable);
    const sorted = reorderShapes(doc, [b, a, d]);
    expect(sorted.shapeIds).toEqual([b, a, protectedId, d]);
    const afterSort = pruneSelection(all, editableIds(sorted));
    expect(afterSort).toBe(all);
    expect([...afterSort.ids]).toEqual([d, a, b]);
    expect(afterSort.primaryId).toBe(b);
    const removed = toggleSelection(afterSort, b, editableIds(sorted));
    expect(removed).toEqual(pair);
    expect(removed.primaryId).toBe(a);
    expect(toggleSelection(removed, d, editable)).toEqual(singleSelection(a));
    expect([...all.ids]).toEqual([d, a, b]);
  });

  it("rejects protected, stale and non-document targets without adding them to the selection", () => {
    const doc = createEditorDocument({ shapes });
    const [a, b, protectedId] = doc.shapeIds;
    const current = singleSelection(a);
    const editable = editableIds(removeShape(doc, b));
    for (const id of [protectedId, b, "vendor", "draft", "unknown"]) {
      expect(toggleSelection(current, id, editable)).toBe(current);
    }
    const replacement = createEditorDocument({ shapes });
    expect(pruneSelection(current, editableIds(replacement))).toEqual(singleSelection(null));
  });

  it("prunes unavailable IDs even during a toggle and never restores them just because they become editable", () => {
    const doc = createEditorDocument({ shapes });
    const [a, b, , d] = doc.shapeIds;
    const editable = editableIds(doc);
    const both = toggleSelection(singleSelection(a), b, editable);
    const withoutB = new Set([a, d]);
    const remaining = pruneSelection(both, withoutB);
    expect(remaining).toEqual(singleSelection(a));
    expect(pruneSelection(remaining, editable)).toBe(remaining);
    expect(toggleSelection(both, b, withoutB)).toEqual(remaining);
    expect(toggleSelection(both, d, withoutB)).toEqual({ ids: new Set([a, d]), primaryId: d });
    expect(pruneSelection(both, new Set([b]))).toEqual(singleSelection(b));
    expect(pruneSelection(both, new Set())).toEqual(singleSelection(null));
    expect([...both.ids]).toEqual([a, b]);
  });
});

it("BAT-04D keeps only the OBB marker, permits uniform scale and leaves ordinary quads unrestricted", () => {
  const quad = {label:"dent",shape_type:"polygon",points:[[7,2],[15,8],[12,12],[4,6]]};
  const obb = {...quad,flags:{annotation_obb:true,reviewed:true}};
  const doc = createEditorDocument({shapes:[quad,obb]});
  const snapshot = copyVectors("demo",{width:20,height:16},doc,new Set(doc.shapeIds),new Set()).snapshot!;
  const dest = {...pasteContext,width:40,height:32,document:createEditorDocument({shapes:[]})};
  expect(snapshot.shapes[1].flags).toEqual({annotation_obb:true});
  const scaled = planPaste(snapshot,dest,"scale");
  expect(scaled.shapes.map(s=>kindOf(s,dest))).toEqual(["polygon","obb"]);
  expect(scaled.shapes[1].points).toEqual([[14,4],[30,16],[24,24],[8,12]]);
  const stretched = {...dest,height:48};
  expect(planPaste(snapshot,stretched,"scale")).toMatchObject({shapes:[],reason:expect.stringMatching(/旋轉框.*等比/)});
  expect(planPaste(snapshot,stretched,"original").shapes[1].points).toEqual(obb.points);
  expect(planPaste({...snapshot,shapes:[quad]},stretched,"scale").shapes[0].points)
    .toEqual([[14,6],[30,24],[24,36],[8,18]]);
});

it("BAT-04D bounds the full circle and never turns it into an ellipse",()=>{
  const shapes=[
    {label:"dent",shape_type:"point",points:[[7.5,9]]},
    {label:"dent",shape_type:"line",points:[[6,6],[13,10]]},
    {label:"dent",shape_type:"circle",points:[[10,8],[7,4]]},
  ];
  const dimensions={width:20,height:16};
  const doc=createEditorDocument({shapes});
  const ids=new Set(doc.shapeIds);
  const snapshot=copyVectors("demo",dimensions,doc,ids,new Set()).snapshot!;
  const dest={...pasteContext,width:40,height:32,document:createEditorDocument({shapes:[]})};
  const policy={...pasteContext,dimensions};
  const move=(dx:number,dy:number)=>translateBatch(doc,ids,dx,dy,policy).document.annotation.shapes.map(s=>s.points);
  expect(move(50,50)).toEqual([[[12.5,12]],[[11,9],[18,13]],[[15,11],[12,7]]]);
  expect(move(-50,-50)).toEqual([[[2.5,6]],[[1,3],[8,7]],[[5,5],[2,1]]]);
  expect(planPaste(snapshot,dest,"scale").shapes.map(s=>s.points)).toEqual([[[15,18]],[[12,12],[26,20]],[[20,16],[14,8]]]);
  const stretched={...dest,height:48};
  expect(planPaste(snapshot,stretched,"scale")).toMatchObject({shapes:[],reason:expect.stringMatching(/圓形.*等比/)});
  expect(planPaste(snapshot,stretched,"original").shapes.map(s=>s.points)).toEqual(shapes.map(s=>s.points));
  expect(planPaste(snapshot,{...dest,height:12},"original").shapes).toEqual([]);
  expect(planPaste({...snapshot,shapes:shapes.slice(0,2)},stretched,"scale").shapes.map(s=>s.points))
    .toEqual([[[15,27]],[[12,18],[26,30]]]);
});
