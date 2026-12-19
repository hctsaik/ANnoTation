import { commitDocument, type EditorDocument, type EditorHistory } from "./editorDocument";
import type { MaskPatch, Shape } from "./types";

export const MAX_MASK_PIXELS = 64 * 1024 * 1024;

type Bounds = Pick<MaskPatch, "x" | "y" | "width" | "height">;

function validBounds({ x, y, width, height }: Bounds) {
  return [x, y, width, height, x + width, y + height].every(Number.isSafeInteger) &&
    x >= 0 && y >= 0 && width > 0 && height > 0 && width * height <= MAX_MASK_PIXELS;
}

/** Only extracts geometry. The PNG must be checked separately before editing. */
export function maskFromShape(shape: Shape, imageWidth: number, imageHeight: number): MaskPatch | null {
  const { points, mask } = shape;
  if (shape.shape_type !== "mask" || typeof mask !== "string" || !mask ||
      !Number.isSafeInteger(imageWidth) || !Number.isSafeInteger(imageHeight) ||
      !Array.isArray(points) || points.length !== 2 ||
      !points.every(p => Array.isArray(p) && p.length === 2 && p.every(Number.isSafeInteger))) return null;
  const [[x, y], [lastX, lastY]] = points;
  const patch = { x, y, width: lastX - x + 1, height: lastY - y + 1, png_base64: mask };
  return validBounds(patch) && lastX < imageWidth && lastY < imageHeight ? patch : null;
}

export function maskPoints(bounds: Bounds): number[][] {
  if (!validBounds(bounds)) throw new RangeError("遮罩範圍無效");
  const { x, y, width, height } = bounds;
  return [[x, y], [x + width - 1, y + height - 1]];
}

/** Image-space pointer coordinates, one byte per pixel in row-major order. */
export function hitMask(bounds: Bounds, pixels: Uint8Array, imageX: number, imageY: number): boolean {
  const { x, y, width, height } = bounds;
  const col = Math.floor(imageX) - x;
  const row = Math.floor(imageY) - y;
  return pixels.length === width * height && col >= 0 && col < width && row >= 0 && row < height &&
    pixels[row * width + col] > 0;
}

export type MaskRaster = Bounds & { pixels: Uint8Array };
export type MaskPoint = { x: number; y: number };

function copyPixels(source: MaskRaster, target: MaskRaster) {
  const x = Math.max(target.x, source.x);
  const end = Math.min(target.x + target.width, source.x + source.width);
  const bottom = Math.min(target.y + target.height, source.y + source.height);
  for (let y = Math.max(target.y, source.y); y < bottom; y++) {
    const start = (y - source.y) * source.width + x - source.x;
    target.pixels.set(source.pixels.subarray(start, start + end - x), (y - target.y) * target.width + x - target.x);
  }
}

function cropMask(raster: MaskRaster): MaskRaster | null {
  const { width, height, pixels } = raster;
  let left = width, right = -1, top = height, bottom = -1;
  for (let row = 0; row < height; row++) {
    const start = row * width;
    let first = 0, last = width - 1;
    while (first < width && !pixels[start + first]) first++;
    if (first === width) continue;
    while (!pixels[start + last]) last--;
    left = Math.min(left, first);
    right = Math.max(right, last);
    top = Math.min(top, row);
    bottom = row;
  }
  if (right === -1) return null;
  const w = right - left + 1, h = bottom - top + 1;
  if (w === width && h === height) return raster;
  const result = { x: raster.x + left, y: raster.y + top, width: w, height: h, pixels: new Uint8Array(w * h) };
  copyPixels(raster, result);
  return result;
}

/** One finished gesture. Identical input retains identity, an empty result needs confirmation. */
export function strokeMask(
  source: MaskRaster | null, imageWidth: number, imageHeight: number, points: readonly MaskPoint[],
  diameter: number, mode: "paint" | "erase",
): MaskRaster | null {
  if (![imageWidth, imageHeight, diameter].every(Number.isSafeInteger) || imageWidth < 1 || imageHeight < 1 ||
      diameter < 1 || diameter > 256 || points.some(p => !Number.isFinite(p.x) || !Number.isFinite(p.y))) {
    throw new RangeError("遮罩筆徑或座標無效");
  }
  if (source && (!validBounds(source) || source.x + source.width > imageWidth || source.y + source.height > imageHeight ||
      source.pixels.length !== source.width * source.height)) throw new RangeError("遮罩與影像尺寸不符");
  if (!points.length || (!source && mode === "erase")) return source;
  const radius = diameter / 2;
  let x = source?.x ?? imageWidth, y = source?.y ?? imageHeight;
  let right = source ? x + source.width : 0, bottom = source ? y + source.height : 0;
  if (mode === "paint") for (const p of points) {
    x = Math.max(0, Math.min(x, Math.floor(p.x - radius)));
    y = Math.max(0, Math.min(y, Math.floor(p.y - radius)));
    right = Math.min(imageWidth, Math.max(right, Math.ceil(p.x + radius)));
    bottom = Math.min(imageHeight, Math.max(bottom, Math.ceil(p.y + radius)));
  }
  const width = right - x, height = bottom - y;
  if (width <= 0 || height <= 0) return source;
  if (width * height > MAX_MASK_PIXELS) throw new RangeError("單一遮罩超過 64 Mi 像素上限");
  const raster = { x, y, width, height, pixels: new Uint8Array(width * height) };
  if (source) copyPixels(source, raster);
  let changed = false;
  const value = mode === "paint" ? 255 : 0;
  for (let i = 0; i < points.length; i++) {
    const a = points[Math.max(i - 1, 0)], b = points[i];
    const dx = b.x - a.x, dy = b.y - a.y, length2 = dx * dx + dy * dy;
    const endX = Math.min(right, Math.ceil(Math.max(a.x, b.x) + radius));
    const endY = Math.min(bottom, Math.ceil(Math.max(a.y, b.y) + radius));
    const startX = Math.max(x, Math.floor(Math.min(a.x, b.x) - radius));
    const startY = Math.max(y, Math.floor(Math.min(a.y, b.y) - radius));
    for (let row = startY; row < endY; row++) for (let col = startX; col < endX; col++) {
      const u = col + 0.5 - a.x, v = row + 0.5 - a.y;
      const t = length2 ? Math.max(0, Math.min(1, (u * dx + v * dy) / length2)) : 0;
      if ((u - t * dx) ** 2 + (v - t * dy) ** 2 > radius * radius) continue;
      const index = (row - y) * width + col - x;
      if (Boolean(raster.pixels[index]) !== Boolean(value)) {
        raster.pixels[index] = value;
        changed = true;
      }
    }
  }
  return changed ? cropMask(raster) : source;
}

/** Bound retained PNG strings, counting shared masks once and keeping at least one undo. */
export function commitMaskStroke(history: EditorHistory, next: EditorDocument, budget = 64 * 1024 * 1024) {
  const result = commitDocument(history, next);
  if (result === history) return result;
  const seen = new Set<string>();
  let bytes = 0;
  for (let i = result.past.length - 1; i >= 0; i--) {
    for (const { mask } of result.past[i].annotation.shapes) {
      if (typeof mask === "string" && !seen.has(mask)) {
        seen.add(mask);
        bytes += mask.length;
      }
    }
    if (bytes > budget) return { ...result, past: result.past.slice(Math.min(i + 1, result.past.length - 1)) };
  }
  return result;
}

export type SamStroke = { points: MaskPoint[]; diameter: number; mode: "paint" | "erase" };

/** Replay even strokes that were no-ops on the old mask. Later predictions may differ there. */
export function mergeSamMask(base: MaskRaster, width: number, height: number, strokes: readonly SamStroke[],
  prompts: readonly (MaskPoint & { kind: "fg" | "bg" })[]): MaskRaster {
  let result: MaskRaster | null = base;
  for (const stroke of strokes) {
    result = strokeMask(result, width, height, stroke.points, stroke.diameter, stroke.mode);
  }
  if (!result || !result.pixels.some(Boolean)) throw new RangeError("遮罩不可為空，已保留上次結果。");
  for (const [index, p] of prompts.entries()) {
    if (hitMask(result, result.pixels, p.x, p.y) !== (p.kind === "fg")) {
      throw new RangeError(`第 ${index + 1} 點與遮罩不符，已保留上次結果。請移除最近一點或復原筆畫。`);
    }
  }
  return result;
}
