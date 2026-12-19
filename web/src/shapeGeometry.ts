import { rectangleToBox } from "./annotationModel";
import type { Shape } from "./types";

type ImageSize = { width: number; height: number };
type EditableKind = "rectangle" | "polygon" | "obb" | "point" | "line" | "circle";
type GeometryValidation = { valid: true; kind: EditableKind } | { valid: false; reason: string };

// Some imports explicitly close a polygon. Never pop a point from the source.
export function polygonVertices(points: number[][]) {
  const first = points[0];
  const last = points.at(-1);
  return last && last[0] === first[0] && last[1] === first[1] ? points.slice(0, -1) : points;
}

function cross(a: number[], b: number[], c: number[]) {
  return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
}

function polygonError(points: number[][]): string | null {
  const n = points.length;
  if (n < 3) return "多邊形至少需要三個頂點。";
  if (new Set(points.map(([x, y]) => `${x},${y}`)).size !== n) return "多邊形的頂點不可重複。";
  if (points.every((p) => cross(points[0], points[1], p) === 0)) return "所有頂點共線，無法形成多邊形。";
  let twiceArea = 0;
  const edges = points.map((a, i) => {
    const b = points[(i + 1) % n];
    twiceArea += cross(points[0], a, b);
    return { a, b, i, left: Math.min(a[0], b[0]), right: Math.max(a[0], b[0]),
      top: Math.min(a[1], b[1]), bottom: Math.max(a[1], b[1]) };
  });
  // A bow tie can have zero signed area. Report the crossing first.
  // Compare only edges whose bounds overlap. Non-neighbouring edges must
  // neither cross nor touch, including collinear overlap.
  edges.sort((a, b) => a.left - b.left);
  for (const [index, edge] of edges.entries()) {
    for (let j = index + 1; j < n && edges[j].left <= edge.right; j++) {
      const other = edges[j];
      const gap = Math.abs(edge.i - other.i);
      if (gap === 1 || gap === n - 1 || other.top > edge.bottom || other.bottom < edge.top) continue;
      const { a, b } = edge;
      const { a: c, b: d } = other;
      if (Math.sign(cross(a, b, c)) * Math.sign(cross(a, b, d)) <= 0 &&
          Math.sign(cross(c, d, a)) * Math.sign(cross(c, d, b)) <= 0) {
        return `多邊形自交，請檢查第 ${edge.i + 1} 和第 ${other.i + 1} 條邊。`;
      }
    }
  }
  return Number.isFinite(twiceArea) && twiceArea !== 0 ? null : "多邊形面積必須是非零的有限數值。";
}

/** Validate a proposed edit without clamping, rounding or modifying the caller's vertices. */
export function validateGeometry(shape: Shape, { width, height }: ImageSize, source: "edit" | "import" = "edit"): GeometryValidation {
  const { shape_type: kind, points } = shape;
  if ((kind !== "rectangle" && kind !== "polygon" && kind !== "point" && kind !== "line" && kind !== "circle") || shape.mask != null ||
      shape.mask_patch != null) {
    return { valid: false, reason: "此圖形受保護，無法修改輪廓。" };
  }
  if (!Number.isFinite(width) || width <= 0 || !Number.isFinite(height) || height <= 0) {
    return { valid: false, reason: "無法確認影像尺寸。" };
  }
  if (!Array.isArray(points)) return { valid: false, reason: "缺少頂點座標。" };
  for (const [index, point] of points.entries()) {
    if (!Array.isArray(point) || point.length !== 2 || !Number.isFinite(point[0]) || !Number.isFinite(point[1])) {
      return { valid: false, reason: `第 ${index + 1} 個頂點的座標必須是兩個有限數值。` };
    }
    if (point[0] < 0 || point[0] > width || point[1] < 0 || point[1] > height) {
      return { valid: false, reason: `第 ${index + 1} 個頂點超出影像範圍。` };
    }
  }
  if (shape.flags?.annotation_obb === true) {
    return kind === "polygon" && validObb(points)
      ? { valid: true, kind: "obb" }
      : { valid: false, reason: "旋轉框須有四個順時針直角頂點，兩條對角線的中點須相同。" };
  }
  if (kind === "point") {
    return points.length===1 ? {valid:true,kind} : {valid:false,reason:"點只能有一組座標。"};
  }
  if (kind === "line" || kind === "circle") {
    if (points.length!==2) return {valid:false,reason:"需要兩組座標。"};
    const [[x,y],[a,b]]=points;
    const length=Math.hypot(a-x,b-y);
    if (!length) return {valid:false,reason:kind==="line" ? "線段長度必須大於零。" : "半徑必須大於零。"};
    if (kind==="circle" && length>Math.min(x,y,width-x,height-y))
      return {valid:false,reason:"圓周超出影像範圍。"};
    return {valid:true,kind};
  }
  if (kind === "rectangle") {
    if (!rectangleToBox(shape)) return { valid: false, reason: "矩形必須與座標軸對齊，且寬高都要大於零。" };
  } else {
    const reason = polygonError(source === "import" ? polygonVertices(points) : points);
    if (reason) return { valid: false, reason };
  }
  return { valid: true, kind };
}

/** Classify an import without converting protected shapes into editable outlines. */
export function kindOf(shape: Shape, size: ImageSize): EditableKind | "protected" {
  const result = validateGeometry(shape, size, "import");
  return result.valid ? result.kind : "protected";
}

type PolygonHit = { part: "vertex"; index: number; distance: number } |
  { part: "edge"; index: number; distance: number; projection: [number, number] } |
  { part: "interior"; distance: 0 };

/** Test a classified polygon. Positions use image pixels, distances use CSS pixels. */
export function hitTest(points: number[][], { x, y, scaleX, scaleY }: {
  x: number; y: number; scaleX: number; scaleY: number;
}, kind: "polygon"|"point"|"line"|"circle"="polygon"): PolygonHit | null {
  if (![x, y, scaleX, scaleY].every(Number.isFinite) || scaleX <= 0 || scaleY <= 0) return null;
  if(kind==="circle") {
    const [[cx,cy],[px,py]]=points;
    const radius=Math.hypot(px-cx,py-cy);
    const dx=x-cx,dy=y-cy;
    const center=Math.hypot(dx*scaleX,dy*scaleY);
    const handle=Math.hypot((x-px)*scaleX,(y-py)*scaleY);
    if(Math.min(center,handle)<=6) return {part:"vertex",index:handle<center?1:0,distance:Math.min(center,handle)};
    const length=Math.hypot(dx,dy);
    const ratio=radius/length;
    const gap=Math.abs(1-ratio)*center;
    if(gap<=6) return {part:"edge",index:0,distance:gap,projection:[cx+dx*ratio,cy+dy*ratio]};
    return length<radius ? {part:"interior",distance:0} : null;
  }
  if(kind==="point") {
    const distance=Math.hypot((x-points[0][0])*scaleX,(y-points[0][1])*scaleY);
    return distance<=6 ? {part:"vertex",index:0,distance} : null;
  }
  const vertices = kind==="polygon" ? polygonVertices(points) : points;
  if (vertices.length < (kind==="line" ? 2 : 3)) return null;
  const radius = 6;
  let vertex: PolygonHit | null = null;
  let edge: PolygonHit | null = null;
  let inside = false;
  for (const [index, a] of vertices.entries()) {
    const b = vertices[(index + 1) % vertices.length];
    const ax = (a[0] - x) * scaleX;
    const ay = (a[1] - y) * scaleY;
    const bx = (b[0] - x) * scaleX;
    const by = (b[1] - y) * scaleY;
    const distance = Math.hypot(ax, ay);
    if (distance <= radius && (!vertex || distance < vertex.distance)) {
      vertex = { part: "vertex", index, distance };
    }
    const dx = bx - ax;
    const dy = by - ay;
    // Project the pointer (the origin) onto the finite segment, including the closing edge.
    const t = Math.max(0, Math.min(1, -(ax * dx + ay * dy) / (dx * dx + dy * dy)));
    const gap = Math.hypot(ax + t * dx, ay + t * dy);
    if (gap <= radius && (!edge || gap < edge.distance)) {
      edge = { part: "edge", index, distance: gap,
        projection: [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])] };
    }
    if ((ay > 0) !== (by > 0) && ax - ay * dx / dy > 0) inside = !inside;
  }
  return vertex ?? edge ?? (inside ? { part: "interior", distance: 0 } : null);
}

/** Build an unvalidated drag preview from the original vertices, never from the previous frame. */
export function offsetVertices(vertices: number[][], dx: number, dy: number, vertex: number | null = null) {
  if (dx === 0 && dy === 0) return vertices;
  const points = vertices.map((point, index) =>
    vertex === null || index === vertex ? [point[0] + dx, point[1] + dy] : point);
  return points.every(([x, y], i) => x === vertices[i][0] && y === vertices[i][1]) ? vertices : points;
}

/** Deltas are in original image pixels. Return the input on a rejected or empty move. */
export function translate(shape: Shape, dx: number, dy: number, size: ImageSize): Shape {
  if (!Number.isFinite(dx) || !Number.isFinite(dy) || (dx === 0 && dy === 0)) return shape;
  const kind = kindOf(shape, size);
  if (kind === "protected") return shape;
  const vertices = kind === "polygon" ? polygonVertices(shape.points) : shape.points;
  const points = offsetVertices(vertices, dx, dy);
  if (points === vertices) return shape;
  // Adding a large offset can round distinct coordinates to the same value.
  // A newly coincident last vertex is not an imported closing point.
  const moved = { ...shape, points };
  return validateGeometry(moved, size).valid ? moved : shape;
}

function axis(a: number[], b: number[]) {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const length = Math.hypot(dx, dy);
  return [dx / length, dy / length];
}

function validObb(points: number[][]) {
  if (points.length !== 4) return false;
  const [a,b,c,d] = points;
  if (Math.hypot(a[0] + c[0] - b[0] - d[0], a[1] + c[1] - b[1] - d[1]) / 2 > 0.001) return false;
  return points.every((v, i) => {
    const next = points[(i+1)%4], after = points[(i+2)%4];
    const u = axis(v, next), w = axis(next, after);
    return cross(v, next, after) > 0 && Math.abs(u[0]*w[0] + u[1]*w[1]) <= 0.00001;
  });
}

/** Starting corner and first edge define the local axes, even past a half turn. */
export function boxCorners(shape: Shape) {
  const box = rectangleToBox(shape);
  if (!box) return shape.points;
  const { x, y, width, height } = box;
  return [[x,y], [x+width,y], [x+width,y+height], [x,y+height]];
}

export function rotateBox(shape: Shape, radians: number, size: ImageSize): Shape {
  const kind = kindOf(shape, size);
  if ((kind !== "rectangle" && kind !== "obb") || !Number.isFinite(radians) || radians % (2 * Math.PI) === 0) return shape;
  const corners = boxCorners(shape);
  const cx = (corners[0][0]+corners[2][0])/2, cy = (corners[0][1]+corners[2][1])/2;
  const cos = Math.cos(radians), sin = Math.sin(radians);
  const points = corners.map(([x,y]) => [cx + (x-cx)*cos - (y-cy)*sin, cy + (x-cx)*sin + (y-cy)*cos]);
  const next = { ...shape, shape_type: "polygon", flags: { ...shape.flags, annotation_obb: true }, points };
  return validateGeometry(next, size).valid ? next : shape;
}

/** Project onto the two axes from the fixed corner, rejecting flips or collapse. */
export function resizeObb(shape: Shape, index: number, to: number[], size: ImageSize): Shape {
  if (kindOf(shape, size) !== "obb" || !Number.isInteger(index) || index < 0 || index > 3) return shape;
  const points = shape.points.slice();
  if (points[index][0] === to[0] && points[index][1] === to[1]) return shape;
  const anchor = points[(index+2)%4];
  const dx = to[0]-anchor[0], dy = to[1]-anchor[1];
  for (const neighbor of [(index+1)%4, (index+3)%4]) {
    const [x,y] = axis(anchor, points[neighbor]);
    const length = dx*x + dy*y;
    if (!(length > 0)) return shape;
    points[neighbor] = [anchor[0]+length*x, anchor[1]+length*y];
  }
  points[index] = [...to];
  const next = { ...shape, points };
  return validateGeometry(next, size).valid ? next : shape;
}
