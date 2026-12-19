import type { Annotation, Shape } from "./types";

// Only annotation is serialized. Editor IDs identify positions across immutable edits,
// independently of any IDs or other metadata provided by the original file.
export type EditorDocument = { annotation: Annotation; shapeIds: string[] };
// id is the primary member. Only a null selection represents no selected objects.
export type ShapeSelection = { readonly id: string; readonly ids: ReadonlySet<string>; readonly canHandoff: boolean };

let nextId = 0;

function newShapeId(): string {
  return `shape-${++nextId}`;
}

export function createEditorDocument(annotation: Annotation): EditorDocument {
  return { annotation, shapeIds: annotation.shapes.map(newShapeId) };
}

const HISTORY_LIMIT = 50;
export type EditorHistory = {
  past: readonly EditorDocument[];
  present: EditorDocument;
  future: readonly EditorDocument[];
};

export function createEditorHistory(annotation: Annotation): EditorHistory {
  return { past: [], present: createEditorDocument(annotation), future: [] };
}

export function commitDocument(history: EditorHistory, next: EditorDocument): EditorHistory {
  if (next === history.present) return history;
  return { past: [...history.past, history.present].slice(-HISTORY_LIMIT), present: next, future: [] };
}

export function undoDocument(history: EditorHistory): EditorHistory {
  const previous = history.past.at(-1);
  if (!previous) return history;
  return { past: history.past.slice(0, -1), present: previous, future: [...history.future, history.present] };
}

export function redoDocument(history: EditorHistory): EditorHistory {
  const next = history.future.at(-1);
  if (!next) return history;
  return { past: [...history.past, history.present], present: next, future: history.future.slice(0, -1) };
}

export function replaceShape(doc: EditorDocument, id: string, patch: Partial<Shape>): EditorDocument {
  const index = doc.shapeIds.indexOf(id);
  if (index === -1) return doc;
  const shapes = doc.annotation.shapes.slice();
  shapes[index] = { ...shapes[index], ...patch };
  return { annotation: { ...doc.annotation, shapes }, shapeIds: doc.shapeIds };
}

export function removeShape(doc: EditorDocument, id: string): EditorDocument {
  return removeShapes(doc, new Set([id]));
}

export function removeShapes(doc: EditorDocument, ids: ReadonlySet<string>): EditorDocument {
  const shapeIds = doc.shapeIds.filter((id) => !ids.has(id));
  if (shapeIds.length === doc.shapeIds.length) return doc;
  const shapes = doc.annotation.shapes.filter((_, index) => !ids.has(doc.shapeIds[index]));
  return { annotation: { ...doc.annotation, shapes }, shapeIds };
}

// Only reorder the participating layers. Other shapes keep their original slots.
export function reorderShapes(doc: EditorDocument, orderedIds: string[]): EditorDocument {
  const positions = new Map(doc.shapeIds.map((id, index) => [id, index]));
  const slots = orderedIds.map((id) => positions.get(id) ?? -1);
  if (slots.includes(-1) || new Set(slots).size !== slots.length) return doc;
  slots.sort((a, b) => a - b);
  const shapes = doc.annotation.shapes.slice();
  const shapeIds = doc.shapeIds.slice();
  orderedIds.forEach((id, index) => {
    shapeIds[slots[index]] = id;
    shapes[slots[index]] = doc.annotation.shapes[positions.get(id)!];
  });
  return { annotation: { ...doc.annotation, shapes }, shapeIds };
}

// Omit the anchor to append. An outdated anchor must not silently change the order.
export function insertShape(doc: EditorDocument, shape: Shape, beforeId?: string): EditorDocument {
  const index = beforeId === undefined ? doc.shapeIds.length : doc.shapeIds.indexOf(beforeId);
  if (index === -1) return doc;
  const shapes = doc.annotation.shapes.slice();
  const shapeIds = doc.shapeIds.slice();
  shapes.splice(index, 0, shape);
  shapeIds.splice(index, 0, newShapeId());
  return { annotation: { ...doc.annotation, shapes }, shapeIds };
}

// Allocate the entire paste in one pass, including when the clipboard has thousands of shapes.
export function appendShapes(doc: EditorDocument, shapes: Shape[]): EditorDocument {
  if (!shapes.length) return doc;
  return {
    annotation: { ...doc.annotation, shapes: doc.annotation.shapes.concat(shapes) },
    shapeIds: doc.shapeIds.concat(shapes.map(newShapeId)),
  };
}
