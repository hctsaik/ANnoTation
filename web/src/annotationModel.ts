import { minimumAnnotationConfidence } from "./datasetAnalysisModel";
import type { Annotation, Shape } from "./types";

export type Box = { x: number; y: number; width: number; height: number; label: string; score?: number | null; source?: Shape };

export function rectangleToBox(shape: Shape): Box | null {
  if (shape.shape_type !== "rectangle" || !Array.isArray(shape.points) || shape.points.length < 2) return null;
  const first = shape.points[0];
  const second = shape.points[1];
  if (!first || !second || first.length < 2 || second.length < 2) return null;
  const x = Math.min(Number(first[0]), Number(second[0]));
  const y = Math.min(Number(first[1]), Number(second[1]));
  const x2 = Math.max(Number(first[0]), Number(second[0]));
  const y2 = Math.max(Number(first[1]), Number(second[1]));
  if (![x, y, x2, y2].every(Number.isFinite) || x2 <= x || y2 <= y) return null;
  return { x, y, width: x2 - x, height: y2 - y, label: shape.label, score: shape.score, source: shape };
}

export function boxToRectangle(box: Box): Shape {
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
    points: [[box.x, box.y], [box.x + box.width, box.y + box.height]],
  };
}

export function replaceRectangles(annotation: Annotation, boxes: Box[]): Annotation {
  const shapes: Shape[] = [];
  let inserted = false;
  for (const shape of annotation.shapes) {
    if (shape.shape_type === "rectangle") {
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

export function filterItems<T extends { name: string; relative_folder?: string; has_annotation?: boolean; has_classification?: boolean; review_status?: string; classification?: string; labels?: string[]; shapes?: Shape[]; max_conf?: number }>(
  items: T[],
  query: string,
  status: string,
  classification = "all",
  confidence = "all",
  label = "all",
): T[] {
  const normalized = query.trim().replaceAll("\\", "/").toLocaleLowerCase();
  return items.filter((item) => {
    const path = item.relative_folder ? `${item.relative_folder}/${item.name}` : item.name;
    const matchesQuery = !normalized || path.replaceAll("\\", "/").toLocaleLowerCase().includes(normalized);
    const matchesStatus =
      status === "all" ||
      (status === "annotated" && Boolean(item.has_annotation)) ||
      (status === "pending" && !item.has_annotation) ||
      (status === "classified" && Boolean(item.has_classification)) ||
      (status === "unclassified" && !item.has_classification) ||
      (status === "approved" && item.review_status === "approved") ||
      (status === "rejected" && item.review_status === "rejected") ||
      (status === "review-pending" && (!item.review_status || item.review_status === "pending"));
    const matchesClassification = classification === "all" ||
      (classification === "unclassified" && !item.classification) ||
      (classification !== "unclassified" && item.classification === classification);
    const itemLabels = item.labels ?? item.shapes?.map((shape) => shape.label) ?? [];
    const matchesLabel = label === "all" || itemLabels.includes(label);
    if (!matchesQuery || !matchesStatus || !matchesClassification || !matchesLabel) return false;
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
