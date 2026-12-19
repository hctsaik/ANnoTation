import { removeShapes, type EditorDocument } from "./editorDocument";
import { kindOf, polygonVertices, translate, validateGeometry } from "./shapeGeometry";
import type { Annotation, Shape } from "./types";

export type VectorSnapshot = {
  manifestId: string;
  width: number;
  height: number;
  shapes: Shape[];
  omittedFields?: string[];
};

const vectorFields = new Set(["label", "shape_type", "points", "group_id", "description", "difficult", "attributes"]);

function validSize({ width, height }: { width: number; height: number }) {
  return Number.isSafeInteger(width) && Number.isSafeInteger(height) && width > 0 && height > 0;
}

function hasMask(shape: Shape) {
  return shape.shape_type === "mask" || shape.mask != null || shape.mask_patch != null;
}

function vectorData(shape: Shape, omitted: Set<string>): Shape {
  const { label, shape_type, points } = shape;
  const vector: Shape = { label, shape_type, points };
  for (const key of Object.keys(shape)) {
    if (key === "flags" && shape.flags?.annotation_obb === true) {
      vector.flags = { annotation_obb: true };
      for (const flag of Object.keys(shape.flags)) if (flag !== "annotation_obb") omitted.add(`flags.${flag}`);
    } else if (vectorFields.has(key)) vector[key] = shape[key];
    else if (shape[key] != null) omitted.add(key);
  }
  return vector;
}

export function copyVectors(
  manifestId: string, size: { width: number; height: number },
  source: { annotation: Annotation; shapeIds: readonly string[] },
  ids: ReadonlySet<string>, lockedLabels: ReadonlySet<string>,
): { snapshot: VectorSnapshot | null; reason: string | null } {
  const reject = (reason: string) => ({ snapshot: null, reason });
  const { width, height } = size;
  if (!manifestId || !validSize(size)) {
    return reject("無法確認來源工作區或影像尺寸，請重新載入。");
  }
  const { annotation, shapeIds } = source;
  if (!ids.size || shapeIds.length !== annotation.shapes.length) return reject("請重新選取要複製的物件。");
  const selected = annotation.shapes.filter((_, slot) => ids.has(shapeIds[slot]));
  if (selected.some(hasMask)) {
    return reject("選取包含遮罩，無法跨圖複製。已清除先前複製的物件。");
  }
  if (selected.length !== ids.size) return reject("選取已失效，請重新選取。");
  for (const shape of selected) {
    if (lockedLabels.has(shape.label)) return reject(`「${shape.label}」已鎖定，請先解鎖。`);
    if (kindOf(shape, size) === "protected") return reject("只能跨圖複製有效的矩形、旋轉框、多邊形、點、線段與圓形。");
  }
  // Copy only vector data from the current draft. Never retain its parent
  // annotation, image payload, file paths, or editor IDs across images.
  const omitted = new Set<string>();
  const shapes = selected.map(shape => vectorData(shape, omitted));
  const snapshot: VectorSnapshot = { manifestId, width, height, shapes: structuredClone(shapes) };
  if (omitted.size) snapshot.omittedFields = [...omitted];
  return { snapshot, reason: null };
}

export type PasteMode = "original" | "scale";
type PasteVersion = {
  manifestId: string;
  itemKey: string;
  revision: string;
  document: EditorDocument;
  width: number;
  height: number;
};
type LabelPolicy = {
  lockedLabels: ReadonlySet<string>;
  isVisibleLabel: (label: string) => boolean;
};
export type PasteTarget = PasteVersion & LabelPolicy & { labels: readonly string[] };
export type PastePlan = { mode: PasteMode; shapes: Shape[]; omittedFields: string[]; reason: string | null };

function portableAttribute(key: string, value: unknown) {
  // Match metadata in both LabelMe-style snake_case and camelCase imports.
  const name = key.trim().replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase();
  if (!name || ["__proto__", "prototype", "constructor"].includes(name)) return false;
  if (/(^|[_. -])(id|score|confidence|prediction|predicted|model|provider|source|provenance|review|reviewed|verified|approved|rejected|image|file|path)([_. -]|$)/.test(name)) return false;
  return typeof value === "string" || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value));
}

/** Pass the target captured at preview as expected when rechecking against the live editor. */
export function planPaste(
  snapshot: VectorSnapshot, target: PasteTarget, mode: PasteMode, expected: PasteVersion = target,
): PastePlan {
  const reject = (reason: string): PastePlan => ({ mode, shapes: [], omittedFields: [], reason });
  if (!snapshot.manifestId || snapshot.manifestId !== target.manifestId || expected.manifestId !== target.manifestId) {
    return reject("工作區已變更，請重新複製物件。");
  }
  if (!validSize(snapshot) || !validSize(target)) return reject("無法確認來源或目的影像尺寸。");
  if (!target.itemKey || typeof target.revision !== "string" || !/^[0-9a-f]{64}$/.test(target.revision)) {
    return reject("無法確認目的影像的標注版本，請重新載入。");
  }
  // Unsaved edits can keep both the server revision and every shape ID.
  if (target.document !== expected.document || target.revision !== expected.revision ||
      target.itemKey !== expected.itemKey || target.width !== expected.width || target.height !== expected.height) {
    return reject("目的影像或標注已變更，請重新預覽。");
  }
  if (!snapshot.shapes.length) return reject("沒有可貼上的物件。");
  if (target.document.annotation.shapes.length + snapshot.shapes.length > 10_000) {
    return reject("貼上後將超過每張影像 10,000 個物件的上限。");
  }
  const labels = new Set(target.labels);
  const scaleX = mode === "scale" ? target.width / snapshot.width : 1;
  const scaleY = mode === "scale" ? target.height / snapshot.height : 1;
  const omitted = new Set(snapshot.omittedFields);
  const used = new Set(target.document.annotation.shapes.map(shape => shape.group_id));
  const groups = new Map<number, number>();
  let nextGroup = 1;
  const shapes: Shape[] = [];
  for (const [index, source] of snapshot.shapes.entries()) {
    const prefix = `第 ${index + 1} 個物件`;
    if (!source) return reject(`${prefix}缺少圖形資料。`);
    // Validate the original before filtering fields that identify masks or protected geometry.
    if (hasMask(source)) return reject(`${prefix}含遮罩，無法跨圖貼上。`);
    const original = validateGeometry(source, snapshot, "import");
    if (!original.valid) return reject(`${prefix}的來源圖形無效。 ${original.reason}`);
    if ((original.kind === "obb" || original.kind==="circle") && scaleX !== scaleY) {
      return reject(`${prefix}是${original.kind==="circle" ? "圓形" : "旋轉框"}，只能等比縮放。請按原像素貼上。`);
    }
    if (typeof source.label !== "string" || !source.label.trim()) return reject(`${prefix}缺少類別。`);
    if (!labels.has(source.label)) return reject(`${prefix}的類別「${source.label}」目前不可用。`);
    const blocked = labelEditBlock(source.label, target);
    if (blocked) return reject(`${prefix}的類別${blocked}`);
    const shape = vectorData(source, omitted);
    const vertices = shape.shape_type === "polygon" ? polygonVertices(shape.points) : shape.points;
    shape.points = vertices.map(([x, y]) => [
      mode === "scale" && x === snapshot.width ? target.width : x * scaleX,
      mode === "scale" && y === snapshot.height ? target.height : y * scaleY,
    ]);
    const result = validateGeometry(shape, target);
    if (!result.valid) return reject(`${prefix}無法貼上。 ${result.reason}`);
    const group = shape.group_id;
    if (group != null) {
      if (!groups.has(group)) {
        while (used.has(nextGroup)) nextGroup++;
        groups.set(group, nextGroup++);
      }
      shape.group_id = groups.get(group);
    }
    if (Object.hasOwn(shape, "attributes")) {
      const attrs = shape.attributes;
      if (attrs && typeof attrs === "object" && !Array.isArray(attrs)) {
        shape.attributes = Object.fromEntries(Object.entries(attrs).filter(([key, value]) => {
          if (portableAttribute(key, value)) return true;
          omitted.add(`attributes.${key}`);
          return false;
        }));
      } else {
        omitted.add("attributes");
        delete shape.attributes;
      }
    }
    shapes.push(shape);
  }
  return { mode, shapes, omittedFields: [...omitted], reason: null };
}

type EditPolicy = LabelPolicy & { dimensions: { width: number; height: number }; decodedMasks?: WeakSet<Shape> };

export function labelEditBlock(label: string, policy: LabelPolicy, revealLabel?: string): string | null {
  if (policy.lockedLabels.has(label)) return `「${label}」已鎖定，請先解鎖。`;
  if (label !== revealLabel && !policy.isVisibleLabel(label)) return `「${label}」已隱藏，請先顯示該類別。`;
  return null;
}

// Documents are immutable. Match by editor ID, comparing layer order only among
// surviving IDs so inserting/deleting an unrelated earlier shape remains legal.
export function documentEditBlock(
  before: EditorDocument, after: EditorDocument, policy: EditPolicy, revealLabel?: string,
): string | null {
  const oldSlots = new Map(before.shapeIds.map((id, slot) => [id, slot]));
  const newSlots = new Map(after.shapeIds.map((id, slot) => [id, slot]));
  const survivors = after.shapeIds.filter((id) => oldSlots.has(id));
  let rank = 0;
  for (const [id, slot] of oldSlots) {
    const next = newSlots.get(id);
    const original = before.annotation.shapes[slot];
    if (next !== undefined && survivors[rank++] === id && original === after.annotation.shapes[next]) continue;
    const reason = labelEditBlock(original.label, policy);
    if (reason) return reason;
    if (kindOf(original, policy.dimensions) === "protected" && !policy.decodedMasks?.has(original)) return "此圖形受保護，無法修改。";
  }
  for (const [id, slot] of newSlots) {
    const previous = oldSlots.get(id);
    const shape = after.annotation.shapes[slot];
    if (previous !== undefined && before.annotation.shapes[previous] === shape) continue;
    // Only explicit single-object drawing/relabel may reveal its target class.
    const reason = labelEditBlock(shape.label, policy, revealLabel);
    if (reason) return reason;
    if (kindOf(shape, policy.dimensions) === "protected" && !policy.decodedMasks?.has(shape)) return "無法加入受保護或座標無效的圖形。";
  }
  return null;
}

export type BatchAction = { type: "relabel"; label: string } | { type: "remove" };
type BatchEditResult = { document: EditorDocument; reason: string | null };

// Validate the entire group, including members already carrying the target label.
function editableSlots(doc: EditorDocument, ids: ReadonlySet<string>, policy: EditPolicy): number[] | string {
  const slots: number[] = [];
  for (const [slot, id] of doc.shapeIds.entries()) {
    if (!ids.has(id)) continue;
    const shape = doc.annotation.shapes[slot];
    const reason = labelEditBlock(shape.label, policy);
    if (reason) return reason;
    if (kindOf(shape, policy.dimensions) === "protected") return "選取包含受保護的圖形，無法批次修改。";
    slots.push(slot);
  }
  return slots.length === ids.size ? slots : "選取已失效，請重新選取物件。";
}

export function translateBatch(
  doc: EditorDocument, ids: ReadonlySet<string>, dx: number, dy: number, policy: EditPolicy,
): BatchEditResult {
  if (!Number.isFinite(dx) || !Number.isFinite(dy)) return { document: doc, reason: "移動距離無效。" };
  if (!ids.size || (dx === 0 && dy === 0)) return { document: doc, reason: null };
  const slots = editableSlots(doc, ids, policy);
  if (typeof slots === "string") return { document: doc, reason: slots };

  // Each valid vertex permits a range containing zero. Intersect those ranges
  // in image pixels before moving any shape, independently for each axis.
  const { width, height } = policy.dimensions;
  const original = doc.annotation.shapes;
  let moveX = dx, moveY = dy;
  for (const slot of slots) {
    const shape=original[slot];
    if (shape.shape_type==="circle") {
      const [[x,y],[a,b]]=shape.points;
      const r=Math.hypot(a-x,b-y);
      moveX=Math.max(r-x,Math.min(moveX,width-x-r));
      moveY=Math.max(r-y,Math.min(moveY,height-y-r));
      continue;
    }
    for (const [x, y] of shape.points) {
      moveX = Math.max(-x, Math.min(moveX, width - x));
      moveY = Math.max(-y, Math.min(moveY, height - y));
    }
  }
  if (moveX === 0 && moveY === 0) return { document: doc, reason: null };

  const shapes = original.slice();
  for (const slot of slots) {
    const moved = translate(original[slot], moveX, moveY, policy.dimensions);
    if (moved === original[slot]) return { document: doc, reason: "無法維持圖形精度，整組未移動。" };
    shapes[slot] = moved;
  }
  return { document: { ...doc, annotation: { ...doc.annotation, shapes } }, reason: null };
}

export function editBatch(
  doc: EditorDocument, ids: ReadonlySet<string>, action: BatchAction,
  policy: EditPolicy & { labels: readonly string[] },
): BatchEditResult {
  const unchanged = (reason: string | null = null) => ({ document: doc, reason });
  if (!ids.size) return unchanged();
  if (action.type === "relabel") {
    if (!action.label.trim() || !policy.labels.includes(action.label)) return unchanged("請選擇目前工作區的類別。");
    const reason = labelEditBlock(action.label, policy);
    if (reason) return unchanged(reason);
  }

  const slots = editableSlots(doc, ids, policy);
  if (typeof slots === "string") return unchanged(slots);
  if (action.type === "remove") return { document: removeShapes(doc, ids), reason: null };

  const original = doc.annotation.shapes;
  if (slots.every(slot => original[slot].label === action.label)) return unchanged();
  const shapes = original.slice();
  for (const slot of slots) {
    if (original[slot].label !== action.label) shapes[slot] = { ...original[slot], label: action.label };
  }
  return { document: { ...doc, annotation: { ...doc.annotation, shapes } }, reason: null };
}

// Set insertion order records selection recency independently of document or list order.
export type BatchSelection = {
  readonly ids: ReadonlySet<string>;
  readonly primaryId: string | null;
};

export function singleSelection(id: string | null): BatchSelection {
  return { ids: new Set(id === null ? [] : [id]), primaryId: id };
}

function fromSelectionOrder(ids: Set<string>): BatchSelection {
  let primaryId: string | null = null;
  for (const id of ids) primaryId = id;
  return { ids, primaryId };
}

export function pruneSelection(selection: BatchSelection, editableIds: ReadonlySet<string>): BatchSelection {
  let kept: Set<string> | undefined;
  for (const id of selection.ids) {
    if (editableIds.has(id)) continue;
    kept ??= new Set(selection.ids);
    kept.delete(id);
  }
  return kept ? fromSelectionOrder(kept) : selection;
}

export function toggleSelection(
  selection: BatchSelection, id: string, editableIds: ReadonlySet<string>,
): BatchSelection {
  const current = pruneSelection(selection, editableIds);
  if (!editableIds.has(id)) return current;
  const ids = new Set(current.ids);
  if (ids.delete(id)) return fromSelectionOrder(ids);
  ids.add(id);
  return { ids, primaryId: id };
}
