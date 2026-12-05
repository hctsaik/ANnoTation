import { rectangleToBox } from "./annotationModel";
import type { Shape } from "./types";

type Size = { width: number; height: number };

const PALETTE = ["#5ef1c8", "#ffc76e", "#a4b8ff", "#ff9eb4", "#c1f17e", "#8ce5fa"];

export function thumbnailLabelColor(label: unknown) {
  let hash = 0;
  if (typeof label === "string") {
    for (const character of label) hash = (hash * 31 + character.charCodeAt(0)) % PALETTE.length;
  }
  return PALETTE[hash];
}

export function alignedThumbnail(width: number | null | undefined, height: number | null | undefined, rendered?: Size) {
  // Source annotations use original coordinates. EXIF rotation can swap the thumbnail dimensions.
  return typeof width === "number" && width > 0 && typeof height === "number" && height > 0 && Boolean(
    rendered && rendered.width > 0 && rendered.height > 0 &&
    Math.abs(width * rendered.height - height * rendered.width) <= Math.max(width, height),
  );
}

function ThumbnailShape({ shape }: { shape: Shape }) {
  const color = thumbnailLabelColor(shape.label);
  if (shape.shape_type === "rectangle") {
    const box = rectangleToBox(shape);
    if (!box) return null;
    return <rect x={box.x} y={box.y} width={box.width} height={box.height} stroke={color} fill={color} />;
  }
  const points = (Array.isArray(shape.points) ? shape.points : [])
    .filter((point) => Array.isArray(point) && Number.isFinite(point[0]) && Number.isFinite(point[1]));
  if (points.length < 2) return null;
  const coordinates = points.map(([x, y]) => `${x},${y}`).join(" ");
  return shape.shape_type === "polygon" && points.length > 2
    ? <polygon points={coordinates} stroke={color} fill={color} />
    : <polyline points={coordinates} stroke={color} fill="none" />;
}

export function ThumbnailAnnotationOverlay({ width, height, shapes, className }: {
  width?: number | null;
  height?: number | null;
  shapes: readonly Shape[];
  className: string;
}) {
  return <svg className={className} aria-hidden="true" viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="xMidYMid meet">
    {shapes.map((shape, index) => <ThumbnailShape key={index} shape={shape} />)}
  </svg>;
}
