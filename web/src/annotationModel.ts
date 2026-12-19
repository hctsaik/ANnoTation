import { minimumAnnotationConfidence } from "./datasetAnalysisModel";
import type { Annotation, Shape, WorkState } from "./types";

export type Box = { x: number; y: number; width: number; height: number; label: string; score?: number | null; source?: Shape };

export function rectangleToBox(shape: Shape): Box | null {
  const { points } = shape;
  if (shape.shape_type !== "rectangle" || !Array.isArray(points) || (points.length !== 2 && points.length !== 4)) return null;
  if (!points.every((point) => Array.isArray(point) && point.length === 2 && point.every(Number.isFinite))) return null;
  const xs = points.map(([x]) => x);
  const ys = points.map(([, y]) => y);
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  const x2 = Math.max(...xs);
  const y2 = Math.max(...ys);
  if (x2 <= x || y2 <= y) return null;
  if (points.length === 4 && (
    new Set(points.map(([px, py]) => `${px},${py}`)).size !== 4 ||
    points.some(([px, py]) => (px !== x && px !== x2) || (py !== y && py !== y2))
  )) return null;
  return { x, y, width: x2 - x, height: y2 - y, label: shape.label, score: shape.score, source: shape };
}

export function boxToRectangle(box: Box): Shape {
  const { x, y, width, height } = box;
  const x2 = x + width;
  const y2 = y + height;
  const points = box.source?.points?.length === 4
    ? [[x, y], [x2, y], [x2, y2], [x, y2]]
    : [[x, y], [x2, y2]];
  return {
    group_id: null,
    description: "",
    difficult: false,
    shape_type: "rectangle",
    flags: {},
    attributes: {},
    ...box.source,
    label: box.label.trim(),
    score: box.score ?? null,
    points,
  };
}

export function replaceRectangles(annotation: Annotation, boxes: Box[]): Annotation {
  const shapes: Shape[] = [];
  let inserted = false;
  for (const shape of annotation.shapes) {
    // Only replace rectangles the editor actually loaded. Imported malformed
    // or unsupported rectangles are not editable and must not be discarded.
    if (rectangleToBox(shape)) {
      if (!inserted) {
        shapes.push(...boxes.map(boxToRectangle));
        inserted = true;
      }
      continue;
    }
    shapes.push(shape);
  }
  if (!inserted) shapes.push(...boxes.map(boxToRectangle));
  return { ...annotation, shapes };
}

export function filterItems<T extends { name: string; work_state?: WorkState; relative_folder?: string; has_annotation?: boolean; has_classification?: boolean; review_status?: string; classification?: string; labels?: string[]; shapes?: Shape[]; max_conf?: number; shape_count?: number; has_bbox?: boolean }>(
  items: T[],
  query: string,
  status: string,
  classification = "all",
  confidence = "all",
  label = "all",
  objectFilter = "all",
): T[] {
  const normalized = query.trim().replaceAll("\\", "/").toLocaleLowerCase();
  return items.filter((item) => {
    const path = item.relative_folder ? `${item.relative_folder}/${item.name}` : item.name;
    const matchesQuery = !normalized || path.replaceAll("\\", "/").toLocaleLowerCase().includes(normalized);
    const matchesStatus =
      status === "all" || status === item.work_state ||
      (status === "annotated" && Boolean(item.has_annotation)) ||
      (status === "pending" && !item.has_annotation) ||
      (status === "classified" && Boolean(item.has_classification)) ||
      (status === "unclassified" && !item.has_classification) ||
      (status === "approved" && item.review_status === "approved") ||
      (status === "rejected" && item.review_status === "rejected") ||
      (status === "review-pending" && (!item.review_status || item.review_status === "pending"));
    const matchesClassification = classification === "all" ||
      (classification === "unclassified" && !item.classification) ||
      (classification === "__any-classified" && Boolean(item.classification)) ||
      (classification !== "unclassified" && item.classification === classification);
    const itemLabels = item.labels ?? item.shapes?.map((shape) => shape.label) ?? [];
    const matchesLabel = label === "all" || itemLabels.includes(label);
    const hasObjects = (item.shapes?.length ?? item.shape_count ?? Number(Boolean(item.has_bbox))) > 0;
    const matchesObjects = objectFilter === "all" || hasObjects === (objectFilter === "with-objects");
    if (!matchesQuery || !matchesStatus || !matchesClassification || !matchesLabel || !matchesObjects) return false;
    if (confidence === "legacy-low") return Boolean(item.max_conf && item.max_conf > 0 && item.max_conf < 0.5);
    if (confidence !== "low") return true;
    const minConfidence = item.shapes ? minimumAnnotationConfidence(item.shapes) : item.max_conf || null;
    return minConfidence !== null && minConfidence >= 0 && minConfidence < 0.5;
  });
}

export function clampBox(box: Box, imageWidth: number, imageHeight: number): Box {
  const x = Math.max(0, Math.min(imageWidth, box.x));
  const y = Math.max(0, Math.min(imageHeight, box.y));
  const x2 = Math.max(x, Math.min(imageWidth, box.x + box.width));
  const y2 = Math.max(y, Math.min(imageHeight, box.y + box.height));
  return { ...box, x, y, width: x2 - x, height: y2 - y };
}
