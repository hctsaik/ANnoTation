import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { createPortal } from "react-dom";
import { clampBox, rectangleToBox, replaceRectangles, type Box } from "./annotationModel";
import type { Annotation, Shape } from "./types";
import "./annotation-canvas-tools.css";
import "./annotation-canvas-viewport.css";

type Props = {
  itemKey: string;
  imageUrl: string;
  annotation: Annotation;
  labels: string[];
  initialLabel?: string;
  onActiveLabelChange?: (label: string) => void;
  takeInitialFocus?: () => boolean;
  objectListTarget?: HTMLElement | null;
  studio?: boolean;
  readOnly?: boolean;
  readOnlyMessage?: string;
  showStoredShapes?: boolean;
  suggestionShapes?: Shape[];
  suggestionDemo?: boolean;
  onChange: (value: Annotation) => void;
};

type Gesture = {
  kind: "draw" | "move" | "resize";
  pointerId: number;
  index: number;
  startX: number;
  startY: number;
  original?: Box;
  latest?: Box;
  handle?: ResizeHandle;
  symmetric?: boolean;
  before: Box[];
  previousSelection: number;
};

type ResizeHandle = "n" | "ne" | "e" | "se" | "s" | "sw" | "w" | "nw";

const MIN_SIZE = 3;
const MAX_ZOOM = 40;
const DEFAULT_LABELS = ["object"];
const PREVIEW_CONTRAST = 2.2;
const PREVIEW_SATURATION = 1.8;
const ARROW_STEPS: Record<string, [number, number]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
const LABEL_COLORS = [
  { stroke: "#25caa5", caption: "#086652" },
  { stroke: "#46adff", caption: "#1c5d91" },
  { stroke: "#f2b545", caption: "#78500d" },
  { stroke: "#f28789", caption: "#923944" },
  { stroke: "#adce54", caption: "#4e631d" },
  { stroke: "#f69b69", caption: "#8c4a2d" },
];
const tinyBox = ({ width, height }: Box) => width < MIN_SIZE || height < MIN_SIZE;
const sameBounds = (left: Box, right: Box) =>
  left.x === right.x && left.y === right.y && left.width === right.width && left.height === right.height;

function makeEnhancedImage(image: HTMLImageElement) {
  const preview = document.createElement("canvas");
  preview.width = image.naturalWidth;
  preview.height = image.naturalHeight;
  const context = preview.getContext("2d", { willReadFrequently: true });
  if (!context) return image;
  context.drawImage(image, 0, 0);
  const pixels = context.getImageData(0, 0, preview.width, preview.height);
  const { data } = pixels;
  const luminance = (red: number, green: number, blue: number) => Math.round(.299 * red + .587 * green + .114 * blue);
  // Pillow blends against grayscale with single-precision factors and truncates each channel.
  const blend = (base: number, channel: number, factor: number) =>
    Math.trunc(Math.fround(base + Math.fround(factor) * (channel - base)));
  let total = 0;
  for (let index = 0; index < data.length; index += 4) {
    total += luminance(data[index], data[index + 1], data[index + 2]);
  }
  const mean = Math.round(total / (data.length / 4));
  for (let index = 0; index < data.length; index += 4) {
    for (let channel = index; channel < index + 3; channel += 1) {
      data[channel] = blend(mean, data[channel], PREVIEW_CONTRAST);
    }
    const gray = luminance(data[index], data[index + 1], data[index + 2]);
    for (let channel = index; channel < index + 3; channel += 1) {
      data[channel] = blend(gray, data[channel], PREVIEW_SATURATION);
    }
  }
  context.putImageData(pixels, 0, 0);
  return preview;
}

function resizeBox(
  original: Box,
  handle: ResizeHandle,
  dx: number,
  dy: number,
  imageWidth: number,
  imageHeight: number,
  symmetric = false,
): Box {
  if (symmetric) {
    const centerX = original.x + original.width / 2;
    const centerY = original.y + original.height / 2;
    const maxHalfWidth = Math.max(0, Math.min(centerX, imageWidth - centerX));
    const maxHalfHeight = Math.max(0, Math.min(centerY, imageHeight - centerY));
    const halfWidth = handle.includes("e") || handle.includes("w")
      ? Math.min(maxHalfWidth, Math.max(MIN_SIZE / 2, original.width / 2 + (handle.includes("e") ? dx : -dx)))
      : original.width / 2;
    const halfHeight = handle.includes("n") || handle.includes("s")
      ? Math.min(maxHalfHeight, Math.max(MIN_SIZE / 2, original.height / 2 + (handle.includes("s") ? dy : -dy)))
      : original.height / 2;
    return {
      ...original,
      x: centerX - halfWidth,
      y: centerY - halfHeight,
      width: halfWidth * 2,
      height: halfHeight * 2,
    };
  }
  let left = original.x;
  let right = original.x + original.width;
  let top = original.y;
  let bottom = original.y + original.height;
  if (handle.includes("w")) left = Math.max(0, Math.min(right - MIN_SIZE, original.x + dx));
  if (handle.includes("e")) right = Math.min(imageWidth, Math.max(left + MIN_SIZE, original.x + original.width + dx));
  if (handle.includes("n")) top = Math.max(0, Math.min(bottom - MIN_SIZE, original.y + dy));
  if (handle.includes("s")) bottom = Math.min(imageHeight, Math.max(top + MIN_SIZE, original.y + original.height + dy));
  return { ...original, x: left, y: top, width: right - left, height: bottom - top };
}

export function AnnotationCanvas({ itemKey, imageUrl, annotation, labels, initialLabel, onActiveLabelChange, takeInitialFocus, objectListTarget, studio = false, readOnly = false, readOnlyMessage, showStoredShapes = true, suggestionShapes, suggestionDemo = false, onChange }: Props) {
  const hintId = useId();
  const classResultsId = useId();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const classSearchRef = useRef<HTMLInputElement>(null);
  const classResultsRef = useRef<HTMLDivElement>(null);
  const coordinateRef = useRef<HTMLOutputElement>(null);
  const frameRef = useRef<HTMLDivElement>(null);
  const imageRef = useRef<HTMLImageElement | null>(null);
  const enhancedImageRef = useRef<CanvasImageSource | null>(null);
  const gestureRef = useRef<Gesture | null>(null);
  const lastOverlapClick = useRef<{ x: number; y: number; index: number } | null>(null);
  const panRef = useRef<{ pointerId: number; clientX: number; clientY: number; scrollLeft: number; scrollTop: number } | null>(null);
  const spaceDownRef = useRef(false);
  const zoomRef = useRef(1);
  const zoomFrame = useRef<number | null>(null);
  const undoRef = useRef<Box[][]>([]);
  const redoRef = useRef<Box[][]>([]);
  const guidePoint = useRef<{ x: number; y: number } | null>(null);
  const guideFrame = useRef<number | null>(null);
  const [boxes, setBoxes] = useState<Box[]>(() => annotation.shapes.map(rectangleToBox).filter((box): box is Box => box !== null));
  const [selected, setSelected] = useState(-1);
  const [activeLabel, setActiveLabel] = useState(() => initialLabel && labels.includes(initialLabel) ? initialLabel : labels[0] ?? "object");
  const [dimensions, setDimensions] = useState({ width: annotation.imageWidth ?? 0, height: annotation.imageHeight ?? 0 });
  const [tool, setTool] = useState<"draw" | "select">("draw");
  const [zoom, setZoom] = useState(1);
  const [panMode, setPanMode] = useState(false);
  const [spacePan, setSpacePan] = useState(false);
  const [fitSize, setFitSize] = useState({ width: 0, height: 0 });
  const [undoCount, setUndoCount] = useState(0);
  const [redoCount, setRedoCount] = useState(0);
  const [classQuery, setClassQuery] = useState("");
  const [classResultIndex, setClassResultIndex] = useState(0);
  const [showLabels, setShowLabels] = useState(true);
  const [crosshair, setCrosshair] = useState(false);
  const [hiddenLabels, setHiddenLabels] = useState<ReadonlySet<string>>(() => new Set());
  const [soloLabel, setSoloLabel] = useState<string | null>(null);
  const [originalOnly, setOriginalOnly] = useState(false);
  const [enhance, setEnhance] = useState(false);
  const editingDisabled = readOnly || originalOnly;
  const showAnnotations = showStoredShapes && !originalOnly;
  const displayPixel = dimensions.width / (fitSize.width * zoom || dimensions.width || 1) || 1;
  const availableLabels = labels.length ? labels : DEFAULT_LABELS;
  const literalQuery = classQuery.trim().toLocaleLowerCase();
  const matchingLabels = literalQuery
    ? availableLabels.filter((label) => label.toLocaleLowerCase().includes(literalQuery))
    : [];
  const activeClassResult = Math.min(classResultIndex, matchingLabels.length - 1);
  const labelCounts = new Map<string, number>();
  if (studio) {
    for (const { label } of boxes) labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1);
    for (const { label, shape_type } of annotation.shapes) {
      if (shape_type !== "rectangle") labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1);
    }
    for (const { label } of suggestionShapes ?? []) labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1);
  }
  const activeSoloLabel = studio && soloLabel !== null && labelCounts.has(soloLabel) ? soloLabel : null;
  const isVisibleLabel = (label: string) => activeSoloLabel !== null ? activeSoloLabel === label : !hiddenLabels.has(label);
  useEffect(() => {
    const results = classResultsRef.current;
    const option = results?.children[activeClassResult];
    if (!results || !(option instanceof HTMLElement)) return;
    const top = option.offsetTop - results.clientTop;
    const bottom = top + option.offsetHeight;
    if (top < results.scrollTop) results.scrollTop = top;
    else if (bottom > results.scrollTop + results.clientHeight) results.scrollTop = bottom - results.clientHeight;
  }, [activeClassResult, literalQuery]);

  useEffect(() => {
    if (!studio || originalOnly || !imageUrl) return;
    function onContrastShortcut(event: WindowEventMap["keydown"]) {
      if (event.key.toLowerCase() !== "c" || event.defaultPrevented || event.repeat || event.isComposing ||
          event.ctrlKey || event.metaKey || event.altKey) return;
      const target = event.target;
      if (target instanceof HTMLElement && (target.isContentEditable || target.closest("input, textarea, select, [role='textbox'], dialog[open]"))) return;
      event.preventDefault();
      setEnhance((current) => !current);
    }
    window.addEventListener("keydown", onContrastShortcut);
    return () => window.removeEventListener("keydown", onContrastShortcut);
  }, [studio, originalOnly, imageUrl]);

  function labelColor(label: string) {
    const index = availableLabels.indexOf(label);
    const slot = index < 0
      ? Array.from(label).reduce((sum, character) => (sum * 31 + character.charCodeAt(0)) % LABEL_COLORS.length, 0)
      : index % LABEL_COLORS.length;
    return LABEL_COLORS[slot];
  }

  useEffect(() => {
    const image = new Image();
    image.onload = () => {
      imageRef.current = image;
      enhancedImageRef.current = null;
      setDimensions({ width: image.naturalWidth, height: image.naturalHeight });
      zoomRef.current = 1;
      setZoom(1);
      setPanMode(false);
      panRef.current = null;
      if (frameRef.current) {
        frameRef.current.scrollLeft = 0;
        frameRef.current.scrollTop = 0;
      }
      paint();
    };
    image.src = imageUrl;
    return () => {
      image.onload = null;
      imageRef.current = null;
      enhancedImageRef.current = null;
      if (zoomFrame.current !== null) cancelAnimationFrame(zoomFrame.current);
      zoomFrame.current = null;
    };
    // A canvas is remounted when the selected image changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [itemKey, imageUrl]);

  useEffect(() => {
    const frame = frameRef.current;
    if (!frame || !dimensions.width || !dimensions.height) return;
    let reflowFrame = 0;
    let lastClientWidth = frame.clientWidth;
    let lastClientHeight = frame.clientHeight;
    let scrollRatioX = 0.5;
    let scrollRatioY = 0.5;
    const rememberScrollPosition = () => {
      if (frame.clientWidth !== lastClientWidth || frame.clientHeight !== lastClientHeight) return;
      const maxX = Math.max(0, frame.scrollWidth - frame.clientWidth);
      const maxY = Math.max(0, frame.scrollHeight - frame.clientHeight);
      if (maxX > 0) scrollRatioX = frame.scrollLeft / maxX;
      if (maxY > 0) scrollRatioY = frame.scrollTop / maxY;
    };
    const updateFit = () => {
      rememberScrollPosition();
      const frameBounds = frame.getBoundingClientRect();
      const availableWidth = Math.max(1, frameBounds.width - 24);
      const availableHeight = Math.max(1, frameBounds.height - 24);
      const scale = Math.min(2, availableWidth / dimensions.width, availableHeight / dimensions.height);
      setFitSize({ width: dimensions.width * scale, height: dimensions.height * scale });
      if (reflowFrame) cancelAnimationFrame(reflowFrame);
      reflowFrame = requestAnimationFrame(() => {
        const nextMaxX = Math.max(0, frame.scrollWidth - frame.clientWidth);
        const nextMaxY = Math.max(0, frame.scrollHeight - frame.clientHeight);
        frame.scrollLeft = nextMaxX * scrollRatioX;
        frame.scrollTop = nextMaxY * scrollRatioY;
        lastClientWidth = frame.clientWidth;
        lastClientHeight = frame.clientHeight;
        rememberScrollPosition();
        reflowFrame = 0;
      });
    };
    frame.addEventListener("scroll", rememberScrollPosition, { passive: true });
    updateFit();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", updateFit);
      return () => {
        frame.removeEventListener("scroll", rememberScrollPosition);
        window.removeEventListener("resize", updateFit);
        if (reflowFrame) cancelAnimationFrame(reflowFrame);
      };
    }
    const observer = new ResizeObserver(updateFit);
    observer.observe(frame);
    return () => {
      observer.disconnect();
      frame.removeEventListener("scroll", rememberScrollPosition);
      if (reflowFrame) cancelAnimationFrame(reflowFrame);
    };
  }, [dimensions]);

  useEffect(() => {
    setActiveLabel((current) => (labels.includes(current) ? current : labels[0] ?? "object"));
  }, [labels]);

  useEffect(() => {
    if (canvasRef.current && takeInitialFocus?.()) canvasRef.current.focus({ preventScroll: true });
  }, [takeInitialFocus, dimensions.width]);

  useEffect(() => {
    if (selected >= 0 && (!boxes[selected] || !showStoredShapes || !isVisibleLabel(boxes[selected].label))) {
      setSelected(-1);
    }
  }, [boxes, selected, showStoredShapes, activeSoloLabel, hiddenLabels]);

  useEffect(() => {
    paint();
    return () => {
      if (guideFrame.current !== null) cancelAnimationFrame(guideFrame.current);
      guideFrame.current = null;
    };
  }, [boxes, selected, dimensions, annotation, labels, showAnnotations, originalOnly, enhance, hiddenLabels, activeSoloLabel, suggestionShapes, suggestionDemo, showLabels, crosshair, studio, displayPixel]);

  function paint() {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    const image = imageRef.current;
    if (!canvas || !ctx || !image || !dimensions.width || !dimensions.height) return;
    if (canvas.width !== dimensions.width || canvas.height !== dimensions.height) {
      canvas.width = dimensions.width;
      canvas.height = dimensions.height;
    }
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    if (enhance && !originalOnly && !enhancedImageRef.current) {
      // Cache the enhanced preview so pointer moves only repaint the overlays.
      enhancedImageRef.current = makeEnhancedImage(image);
    }
    const background = enhance && !originalOnly ? enhancedImageRef.current ?? image : image;
    ctx.drawImage(background, 0, 0, canvas.width, canvas.height);
    for (const shape of showAnnotations ? annotation.shapes : []) {
      if (shape.shape_type === "rectangle" || !isVisibleLabel(shape.label) || !Array.isArray(shape.points) || shape.points.length < 2) continue;
      ctx.beginPath();
      shape.points.forEach(([x, y], index) => index === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y));
      if (shape.shape_type === "polygon") ctx.closePath();
      ctx.strokeStyle = "#f4a340";
      ctx.lineWidth = Math.max(2, canvas.width / 700);
      ctx.stroke();
    }
    (showAnnotations ? boxes : []).forEach((box, index) => {
      if (!isVisibleLabel(box.label)) return;
      const color = labelColor(box.label);
      const active = index === selected;
      ctx.lineWidth = studio ? (active ? 2.5 : 1.5) * displayPixel : Math.max(active ? 3 : 2, canvas.width / 700);
      ctx.strokeStyle = color.stroke;
      ctx.fillStyle = `${color.stroke}${active ? "2a" : "16"}`;
      ctx.fillRect(box.x, box.y, box.width, box.height);
      ctx.strokeRect(box.x, box.y, box.width, box.height);
      if (showLabels) {
        const fontSize = studio ? 11 * displayPixel : Math.max(14, canvas.width / 90);
        const padding = studio ? 5 * displayPixel : 6;
        const captionHeight = fontSize + padding * 1.25;
        ctx.font = `600 ${fontSize}px system-ui, sans-serif`;
        const caption = `${box.label}${box.score == null ? "" : ` ${(box.score * 100).toFixed(0)}%`}`;
        const captionWidth = Math.min(canvas.width, ctx.measureText(caption).width + padding * 2);
        const x = Math.max(0, Math.min(box.x, canvas.width - captionWidth));
        const y = Math.max(0, box.y - captionHeight);
        ctx.fillStyle = color.caption;
        ctx.fillRect(x, y, captionWidth, captionHeight);
        ctx.fillStyle = "#fff";
        ctx.fillText(caption, x + padding, y + fontSize, Math.max(1, captionWidth - padding * 2));
      }
      if (active) {
        const handle = studio ? 8 * displayPixel : Math.max(8, canvas.width / 130);
        ctx.fillStyle = "#fff";
        ctx.strokeStyle = color.caption;
        const handles: Array<[number, number]> = [
          [box.x, box.y], [box.x + box.width / 2, box.y], [box.x + box.width, box.y],
          [box.x + box.width, box.y + box.height / 2], [box.x + box.width, box.y + box.height],
          [box.x + box.width / 2, box.y + box.height], [box.x, box.y + box.height],
          [box.x, box.y + box.height / 2],
        ];
        for (const [x, y] of handles) {
          ctx.fillRect(x - handle / 2, y - handle / 2, handle, handle);
          ctx.strokeRect(x - handle / 2, y - handle / 2, handle, handle);
        }
      }
    });
    if (!originalOnly && suggestionShapes?.length) {
      ctx.save();
      const fontSize = studio ? 11 * displayPixel : Math.max(14, canvas.width / 80);
      const padding = studio ? 5 * displayPixel : 6;
      const captionHeight = fontSize + padding * 1.25;
      ctx.font = `600 ${fontSize}px system-ui, sans-serif`;
      ctx.strokeStyle = "#9265ee";
      ctx.lineWidth = studio ? 2 * displayPixel : Math.max(3, canvas.width / 500);
      ctx.setLineDash(studio ? [7 * displayPixel, 4 * displayPixel] : [8, 5]);
      for (const shape of suggestionShapes) {
        if (!isVisibleLabel(shape.label)) continue;
        const [first, second] = shape.points;
        if (!first || !second) continue;
        if (shape.shape_type === "rectangle") {
          ctx.strokeRect(first[0], first[1], second[0] - first[0], second[1] - first[1]);
        } else {
          ctx.beginPath();
          shape.points.forEach(([x, y], index) => index === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y));
          ctx.closePath();
          ctx.stroke();
        }
        if (showLabels) {
          const caption = `${shape.label}${suggestionDemo || shape.score == null ? "" : ` ${Math.round(shape.score * 100)}%`}`;
          const captionWidth = Math.min(canvas.width, ctx.measureText(caption).width + padding * 2);
          const x = Math.max(0, Math.min(first[0], canvas.width - captionWidth));
          const y = Math.max(0, first[1] - captionHeight);
          ctx.fillStyle = "#5c388c";
          ctx.fillRect(x, y, captionWidth, captionHeight);
          ctx.fillStyle = "#fff";
          ctx.fillText(caption, x + padding, y + fontSize, Math.max(1, captionWidth - padding * 2));
        }
      }
      ctx.restore();
    }
    if (!originalOnly && crosshair && guidePoint.current) {
      const { x, y } = guidePoint.current;
      const screenWidth = canvas.getBoundingClientRect().width;
      const pixel = screenWidth > 0 ? canvas.width / screenWidth : 1;
      ctx.save();
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, canvas.height);
      ctx.moveTo(0, y);
      ctx.lineTo(canvas.width, y);
      ctx.lineWidth = pixel * 3;
      ctx.strokeStyle = "rgba(0, 0, 0, .42)";
      ctx.stroke();
      ctx.lineWidth = pixel;
      ctx.strokeStyle = "rgba(255, 255, 255, .76)";
      ctx.stroke();
      ctx.restore();
    }
  }

  function scheduleGuidePaint() {
    if (guideFrame.current !== null) return;
    guideFrame.current = requestAnimationFrame(() => {
      guideFrame.current = null;
      paint();
    });
  }

  function clearGuide() {
    if (!guidePoint.current) return;
    guidePoint.current = null;
    if (crosshair) scheduleGuidePaint();
  }

  function emit(next: Box[]) {
    if (editingDisabled) return;
    setBoxes(next);
    onChange(replaceRectangles(annotation, next));
  }

  function commit(before: Box[]) {
    undoRef.current = [...undoRef.current.slice(-49), before];
    redoRef.current = [];
    setUndoCount(undoRef.current.length);
    setRedoCount(0);
    lastOverlapClick.current = null;
  }

  function cycleSelection(direction: -1 | 1) {
    const visible = boxes.flatMap(({ label }, index) => isVisibleLabel(label) ? [index] : []);
    const position = visible.indexOf(selected);
    lastOverlapClick.current = null;
    if (!showAnnotations || visible.length === 0) return;
    const next = position < 0
      ? direction > 0 ? 0 : visible.length - 1
      : (position + direction + visible.length) % visible.length;
    setSelected(visible[next]);
  }

  function moveLayer(front: boolean) {
    if (editingDisabled || selected < 0 || !boxes[selected] || gestureRef.current) return;
    const target = front ? boxes.length - 1 : 0;
    if (selected === target) return;
    const next = [...boxes];
    const [box] = next.splice(selected, 1);
    next.splice(target, 0, box);
    commit(boxes);
    setSelected(target);
    emit(next);
  }

  function revealClass(label: string) {
    if (activeSoloLabel !== null && activeSoloLabel !== label) setSoloLabel(label);
    if (hiddenLabels.has(label)) {
      const next = new Set(hiddenLabels);
      next.delete(label);
      setHiddenLabels(next);
    }
  }

  function toggleClassVisibility(label: string) {
    const next = new Set(hiddenLabels);
    if (next.has(label)) next.delete(label);
    else next.add(label);
    setHiddenLabels(next);
    lastOverlapClick.current = null;
  }

  function chooseView(showOriginal: boolean) {
    if (showOriginal === originalOnly) return;
    cancelPointer();
    lastOverlapClick.current = null;
    setOriginalOnly(showOriginal);
  }

  function coords(event: PointerEvent<HTMLCanvasElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return { x: 0, y: 0 };
    const scaleX = event.currentTarget.width / rect.width;
    const scaleY = event.currentTarget.height / rect.height;
    return {
      x: Math.max(0, Math.min(event.currentTarget.width, (event.clientX - rect.left) * scaleX)),
      y: Math.max(0, Math.min(event.currentTarget.height, (event.clientY - rect.top) * scaleY)),
    };
  }

  function resizeHandleAt(box: Box, x: number, y: number): ResizeHandle | null {
    const tolerance = studio ? 8 * displayPixel : Math.max(8, dimensions.width / 260 + 5);
    const midX = box.x + box.width / 2;
    const midY = box.y + box.height / 2;
    const handles: Array<[ResizeHandle, number, number]> = [
      ["nw", box.x, box.y], ["n", midX, box.y], ["ne", box.x + box.width, box.y],
      ["e", box.x + box.width, midY], ["se", box.x + box.width, box.y + box.height],
      ["s", midX, box.y + box.height], ["sw", box.x, box.y + box.height],
      ["w", box.x, midY],
    ];
    const hit = handles
      .map(([name, handleX, handleY]) => ({ name, distance: Math.hypot(x - handleX, y - handleY) }))
      .filter((candidate) => candidate.distance <= tolerance)
      .sort((left, right) => left.distance - right.distance)[0];
    return hit?.name || null;
  }

  const zoomAround = useCallback((nextZoom: number, clientX?: number, clientY?: number) => {
    const frame = frameRef.current;
    const canvas = canvasRef.current;
    const next = Math.max(0.25, Math.min(MAX_ZOOM, nextZoom));
    zoomRef.current = next;
    if (zoomFrame.current !== null) cancelAnimationFrame(zoomFrame.current);
    zoomFrame.current = null;
    if (!frame || !canvas || !fitSize.width || !fitSize.height) {
      setZoom(next);
      return;
    }
    const frameBounds = frame.getBoundingClientRect();
    const canvasBounds = canvas.getBoundingClientRect();
    const localX = clientX === undefined ? frame.clientWidth / 2 : clientX - frameBounds.left;
    const localY = clientY === undefined ? frame.clientHeight / 2 : clientY - frameBounds.top;
    const imageX = canvasBounds.width > 0 ? (localX + frameBounds.left - canvasBounds.left) / canvasBounds.width : 0.5;
    const imageY = canvasBounds.height > 0 ? (localY + frameBounds.top - canvasBounds.top) / canvasBounds.height : 0.5;
    setZoom(next);
    zoomFrame.current = requestAnimationFrame(() => {
      const bounds = canvas.getBoundingClientRect();
      frame.scrollLeft += bounds.left - frameBounds.left + imageX * bounds.width - localX;
      frame.scrollTop += bounds.top - frameBounds.top + imageY * bounds.height - localY;
      zoomFrame.current = null;
    });
  }, [fitSize.height, fitSize.width]);

  useEffect(() => {
    const frame = frameRef.current;
    if (!frame) return;
    function wheelZoom(event: WheelEvent) {
      if ((!event.ctrlKey && !event.metaKey) || !event.deltaY || !event.cancelable || !canvasRef.current) return;
      event.preventDefault();
      if (gestureRef.current || panRef.current) return;
      zoomAround(zoomRef.current * (event.deltaY < 0 ? 1.1 : 0.9), event.clientX, event.clientY);
    }
    frame.addEventListener("wheel", wheelZoom, { passive: false });
    return () => frame.removeEventListener("wheel", wheelZoom);
  }, [zoomAround]);

  function fitImage() {
    if (zoomFrame.current !== null) cancelAnimationFrame(zoomFrame.current);
    zoomFrame.current = null;
    zoomRef.current = 1;
    setZoom(1);
    if (frameRef.current) {
      frameRef.current.scrollLeft = 0;
      frameRef.current.scrollTop = 0;
    }
  }

  function zoomToSelected() {
    const frame = frameRef.current;
    const box = boxes[selected];
    if (!showAnnotations || !frame || !box || !dimensions.width || !fitSize.width) return;
    const fitScale = fitSize.width / dimensions.width;
    const targetZoom = Math.min(
      MAX_ZOOM,
      Math.max(1, Math.min(
        frame.clientWidth / Math.max(1, box.width * fitScale * 1.15),
        frame.clientHeight / Math.max(1, box.height * fitScale * 1.15),
      )),
    );
    if (zoomFrame.current !== null) cancelAnimationFrame(zoomFrame.current);
    zoomRef.current = targetZoom;
    setZoom(targetZoom);
    zoomFrame.current = requestAnimationFrame(() => {
      frame.scrollLeft = (box.x + box.width / 2) * fitScale * targetZoom - frame.clientWidth / 2;
      frame.scrollTop = (box.y + box.height / 2) * fitScale * targetZoom - frame.clientHeight / 2;
      zoomFrame.current = null;
    });
  }

  function pointerDown(event: PointerEvent<HTMLCanvasElement>) {
    if (!dimensions.width || !dimensions.height || gestureRef.current || panRef.current) return;
    if ((event.button !== 0 && event.button !== 1) || event.ctrlKey || event.metaKey) return;
    if (panMode || spaceDownRef.current || event.button === 1) {
      clearGuide();
      event.currentTarget.focus({ preventScroll: true });
      event.preventDefault();
      event.currentTarget.setPointerCapture(event.pointerId);
      if (frameRef.current) {
        panRef.current = {
          pointerId: event.pointerId,
          clientX: event.clientX,
          clientY: event.clientY,
          scrollLeft: frameRef.current.scrollLeft,
          scrollTop: frameRef.current.scrollTop,
        };
      }
      return;
    }
    if (editingDisabled) return;
    event.currentTarget.focus({ preventScroll: true });
    event.currentTarget.setPointerCapture(event.pointerId);
    const { x, y } = coords(event);
    const forcedDraw = tool === "draw" && event.shiftKey;
    const selectedBox = forcedDraw ? undefined : boxes[selected];
    const selectedHandle = selectedBox ? resizeHandleAt(selectedBox, x, y) : null;
    if (selectedBox && selectedHandle) {
      lastOverlapClick.current = null;
      gestureRef.current = {
        kind: "resize", pointerId: event.pointerId, index: selected, handle: selectedHandle,
        startX: x, startY: y, original: selectedBox, symmetric: event.altKey, before: boxes,
        previousSelection: selected,
      };
      return;
    }
    const hits = forcedDraw ? [] : boxes.flatMap((box, index) => (
      isVisibleLabel(box.label) && x >= box.x && x <= box.x + box.width && y >= box.y && y <= box.y + box.height ? [index] : []
    ));
    const last = lastOverlapClick.current;
    let hit = hits.at(-1) ?? -1;
    if (studio && hits.length > 0) {
      hits.sort((left, right) => boxes[left].width * boxes[left].height - boxes[right].width * boxes[right].height || right - left);
      const repeated = last && Math.hypot(last.x - event.clientX, last.y - event.clientY) <= 3;
      const prior = hits.indexOf(repeated ? last.index : selected);
      hit = repeated || event.altKey ? hits[(prior + 1) % hits.length] : hits[0];
    }
    const current = hit >= 0 ? boxes[hit] : undefined;
    lastOverlapClick.current = current ? { x: event.clientX, y: event.clientY, index: hit } : null;
    if (current) {
      setSelected(hit);
      gestureRef.current = { kind: "move", pointerId: event.pointerId, index: hit, startX: x, startY: y, original: current, before: boxes, previousSelection: selected };
    } else if (tool === "draw") {
      revealClass(activeLabel);
      const draft = { x, y, width: 0, height: 0, label: activeLabel };
      setSelected(boxes.length);
      gestureRef.current = { kind: "draw", pointerId: event.pointerId, index: boxes.length, startX: x, startY: y, latest: draft, before: boxes, previousSelection: selected };
      setBoxes([...boxes, draft]);
    } else {
      setSelected(-1);
    }
  }

  function pointerMove(event: PointerEvent<HTMLCanvasElement>) {
    const pan = panRef.current;
    if (pan) {
      if (frameRef.current && event.pointerId === pan.pointerId) {
        frameRef.current.scrollLeft = pan.scrollLeft - (event.clientX - pan.clientX);
        frameRef.current.scrollTop = pan.scrollTop - (event.clientY - pan.clientY);
      }
      return;
    }
    const gesture = gestureRef.current;
    if (gesture && gesture.pointerId !== event.pointerId) return;
    if (!gesture && !crosshair && !coordinateRef.current) return;
    const point = coords(event);
    if (coordinateRef.current) coordinateRef.current.textContent = `${Math.floor(Math.min(dimensions.width - 1, point.x))}, ${Math.floor(Math.min(dimensions.height - 1, point.y))}`;
    if (editingDisabled) return;
    if (crosshair) guidePoint.current = point;
    if (!gesture) {
      if (crosshair) scheduleGuidePaint();
      return;
    }
    const { x, y } = point;
    const dx = x - gesture.startX;
    const dy = y - gesture.startY;
    const next = [...boxes];
    if (gesture.kind === "draw") {
      const x1 = Math.min(gesture.startX, x);
      const y1 = Math.min(gesture.startY, y);
      next[gesture.index] = { x: x1, y: y1, width: Math.abs(dx), height: Math.abs(dy), label: activeLabel };
    } else if (gesture.original) {
      const original = gesture.original;
      next[gesture.index] = gesture.kind === "move"
        ? { ...original, x: original.x + dx, y: original.y + dy }
        : resizeBox(original, gesture.handle || "se", dx, dy, dimensions.width, dimensions.height, gesture.symmetric);
      next[gesture.index] = clampBox(next[gesture.index], dimensions.width, dimensions.height);
    }
    gesture.latest = next[gesture.index];
    setBoxes(next);
  }

  function pointerUp(event: PointerEvent<HTMLCanvasElement>) {
    if (panRef.current) {
      if (event.pointerId === panRef.current.pointerId) panRef.current = null;
      return;
    }
    const gesture = gestureRef.current;
    if (!gesture || gesture.pointerId !== event.pointerId) return;
    if (editingDisabled) {
      cancelPointer(event.pointerId);
      return;
    }
    gestureRef.current = null;
    const latest = gesture.latest;
    if (gesture.kind === "draw") {
      if (!latest || tinyBox(latest)) {
        setBoxes(gesture.before);
        setSelected(gesture.previousSelection);
        return;
      }
    } else if (!latest || !gesture.original || sameBounds(latest, gesture.original)) {
      setBoxes(gesture.before);
      return;
    }
    if (!latest) return;
    const next = [...gesture.before];
    next[gesture.index] = latest;
    commit(gesture.before);
    emit(next);
  }

  function cancelPointer(pointerId?: number) {
    const active = gestureRef.current?.pointerId ?? panRef.current?.pointerId;
    if (active === undefined || pointerId !== undefined && pointerId !== active) return;
    if (gestureRef.current) {
      setBoxes(gestureRef.current.before);
      setSelected(gestureRef.current.previousSelection);
      lastOverlapClick.current = null;
    }
    gestureRef.current = null;
    panRef.current = null;
    const canvas = canvasRef.current;
    if (canvas?.hasPointerCapture?.(active)) canvas.releasePointerCapture(active);
    clearGuide();
  }

  function undo() {
    if (editingDisabled || gestureRef.current) return;
    const previous = undoRef.current.pop();
    if (!previous) return;
    redoRef.current.push(boxes);
    setUndoCount(undoRef.current.length);
    setRedoCount(redoRef.current.length);
    setSelected(-1);
    lastOverlapClick.current = null;
    emit(previous);
  }

  function redo() {
    if (editingDisabled || gestureRef.current) return;
    const next = redoRef.current.pop();
    if (!next) return;
    undoRef.current.push(boxes);
    setUndoCount(undoRef.current.length);
    setRedoCount(redoRef.current.length);
    setSelected(-1);
    lastOverlapClick.current = null;
    emit(next);
  }

  function onKeyDown(event: KeyboardEvent<HTMLCanvasElement>) {
    if (event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    const key = event.key.toLowerCase();
    const command = event.ctrlKey || event.metaKey;
    const plain = !command && !event.altKey && !event.shiftKey;
    const interacting = gestureRef.current || panRef.current;
    if (key === "escape" && (interacting || panMode || selected >= 0)) {
      event.preventDefault();
      event.stopPropagation();
      if (interacting) cancelPointer();
      else if (panMode) setPanMode(false);
      else setSelected(-1);
      return;
    }
    if (interacting) {
      // Prevent navigation or save from consuming an unsaved gesture.
      if (key !== "tab" && (!command || ["s", "z", "y"].includes(key))) event.preventDefault();
      return;
    }
    if (!command && !event.altKey && ["+", "=", "-"].includes(key)) {
      event.preventDefault();
      zoomAround(zoomRef.current * (key === "-" ? 0.9 : 1.1));
      return;
    }
    if (plain && key === " ") {
      spaceDownRef.current = true;
      if (!event.repeat) setSpacePan(true);
      event.preventDefault();
      return;
    }
    if (plain && ["f", "0", "z", "h"].includes(key)) {
      event.preventDefault();
      if (key === "h") {
        if (!event.repeat) togglePan();
      } else if (key === "z") zoomToSelected();
      else fitImage();
      return;
    }
    const direction = ARROW_STEPS[event.key];
    const frame = frameRef.current;
    if (direction && panMode && !command && !event.altKey && frame && zoomRef.current > 1) {
      event.preventDefault();
      const step = event.shiftKey ? 100 : 32;
      frame.scrollLeft += direction[0] * step;
      frame.scrollTop += direction[1] * step;
      return;
    }
    if (studio && showAnnotations && plain && (key === "[" || key === "]")) {
      event.preventDefault();
      cycleSelection(key === "]" ? 1 : -1);
      return;
    }
    if (editingDisabled) return;
    if (studio && command && !event.altKey && !event.shiftKey && selected >= 0 && (key === "[" || key === "]")) {
      event.preventDefault();
      moveLayer(key === "]");
      return;
    }
    if (plain) {
      const label = /^[1-9]$/.test(key) ? availableLabels[Number(key) - 1] : undefined;
      if (label) {
        event.preventDefault();
        assignLabel(label);
        return;
      }
      if (key === "/") {
        event.preventDefault();
        classSearchRef.current?.focus({ preventScroll: true });
        return;
      }
      if (key === "l" || key === "x") {
        event.preventDefault();
        if (!event.repeat) {
          if (key === "l") setShowLabels((current) => !current);
          else toggleCrosshair();
        }
        return;
      }
      if (key === "b" || key === "v") {
        event.preventDefault();
        chooseTool(key === "b" ? "draw" : "select");
        return;
      }
    }
    if (command && !event.altKey && key === "z") {
      event.preventDefault();
      if (event.shiftKey) redo(); else undo();
    } else if (command && !event.altKey && !event.shiftKey && key === "y") {
      event.preventDefault();
      redo();
    } else if (!command && !panMode && direction && boxes[selected]) {
      event.preventDefault();
      const step = event.shiftKey ? 10 : 1;
      const dx = direction[0] * step;
      const dy = direction[1] * step;
      const box = boxes[selected];
      const changed = event.altKey
        ? { ...box, width: Math.max(MIN_SIZE, box.width + dx), height: Math.max(MIN_SIZE, box.height + dy) }
        : { ...box, x: box.x + dx, y: box.y + dy };
      const resized = clampBox(changed, dimensions.width, dimensions.height);
      if (sameBounds(box, resized)) return;
      const next = [...boxes];
      next[selected] = resized;
      commit(boxes);
      emit(next);
    } else if (plain && !panMode && (key === "delete" || key === "backspace") && selected >= 0) {
      event.preventDefault();
      if (event.repeat) return;
      const next = boxes.filter((_box, index) => index !== selected);
      commit(boxes);
      setSelected(-1);
      emit(next);
    }
  }

  function releaseSpacePan() {
    spaceDownRef.current = false;
    setSpacePan(false);
  }

  function changeLabel(index: number, label: string) {
    if (editingDisabled || !boxes[index] || boxes[index].label === label) return;
    const next = boxes.map((box, row) => row === index ? { ...box, label } : box);
    if (index === selected) revealClass(label);
    commit(boxes);
    emit(next);
  }

  function assignLabel(label: string) {
    if (editingDisabled || gestureRef.current) return;
    chooseActiveLabel(label);
    if (selected >= 0) changeLabel(selected, label);
  }

  function chooseActiveLabel(label: string) {
    setActiveLabel(label);
    onActiveLabelChange?.(label);
  }

  function updateClassQuery(value: string) {
    setClassQuery(value);
    setClassResultIndex(0);
  }

  function finishClassSearch(label?: string) {
    if (label) assignLabel(label);
    updateClassQuery("");
    canvasRef.current?.focus({ preventScroll: true });
  }

  function onClassSearchKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (event.key === "Escape") {
      event.preventDefault();
      finishClassSearch();
    } else if (event.key === "Enter") {
      event.preventDefault();
      if (activeClassResult >= 0) finishClassSearch(matchingLabels[activeClassResult]);
    } else if (activeClassResult >= 0 && (event.key === "ArrowUp" || event.key === "ArrowDown")
      && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
      const step = event.key === "ArrowDown" ? 1 : -1;
      event.preventDefault();
      setClassResultIndex((activeClassResult + step + matchingLabels.length) % matchingLabels.length);
    }
  }

  function toggleCrosshair() {
    guidePoint.current = null;
    setCrosshair((current) => !current);
  }

  function sweepTinyBoxes() {
    if (editingDisabled || gestureRef.current) return;
    const next = boxes.filter((box) => !tinyBox(box));
    if (next.length === boxes.length) return;
    commit(boxes);
    setSelected(-1);
    emit(next);
    canvasRef.current?.focus({ preventScroll: true });
  }

  function addCenteredBox() {
    if (editingDisabled || dimensions.width < MIN_SIZE || dimensions.height < MIN_SIZE) return;
    const width = Math.max(MIN_SIZE, Math.round(dimensions.width / 4));
    const height = Math.max(MIN_SIZE, Math.round(dimensions.height / 4));
    const box = { x: Math.floor((dimensions.width - width) / 2), y: Math.floor((dimensions.height - height) / 2), width, height, label: activeLabel };
    revealClass(activeLabel);
    commit(boxes);
    setSelected(boxes.length);
    emit([...boxes, box]);
    canvasRef.current?.focus();
  }

  function chooseTool(mode: "draw" | "select") {
    setTool(mode);
    setPanMode(false);
    canvasRef.current?.focus({ preventScroll: true });
  }

  function togglePan() {
    clearGuide();
    setPanMode((active) => !active);
    canvasRef.current?.focus({ preventScroll: true });
  }

  function leaveImage() {
    clearGuide();
    if (coordinateRef.current) coordinateRef.current.textContent = "—";
  }

  const centerAction = <button className="quiet-button centered-box-action" type="button" aria-label="新增置中框" title="新增置中框"
    disabled={editingDisabled || !imageUrl} onClick={addCenteredBox}><span className="center-action-icon" aria-hidden="true">⊞</span><span>新增置中框</span></button>;
  const cleanupAction = <button className="quiet-button" type="button" disabled={editingDisabled || !boxes.some(tinyBox)} onClick={sweepTinyBoxes}
    title="移除任一邊短於 3 像素的框，可復原">清理小框</button>;
  const viewUtilities = <>
    <button className="quiet-button" type="button" title="放大目前選取框 · Z" onClick={zoomToSelected} disabled={!showAnnotations || selected < 0}>選取框</button>
    {!studio && <button className={`quiet-button ${panMode ? "active" : ""}`} type="button" title="開啟或關閉平移模式 · H" aria-pressed={panMode} aria-keyshortcuts="H" onClick={togglePan}>平移</button>}
  </>;
  const overlayControls = <div className="canvas-overlay-controls" role="group" aria-label="畫布輔助顯示">
    <button className="quiet-button" type="button" aria-pressed={showLabels} aria-keyshortcuts="L"
      onClick={() => setShowLabels((current) => !current)} disabled={editingDisabled}>顯示標籤</button>
    <button className="quiet-button" type="button" aria-pressed={crosshair} aria-keyshortcuts="X"
      onClick={toggleCrosshair} disabled={editingDisabled}>十字輔助線</button>
  </div>;
  const selectedBox = boxes[selected];
  const canCycle = showAnnotations && boxes.some((box) => isVisibleLabel(box.label));
  const objectList = <div className="annotation-object-list">
    {studio && (boxes.length > 0 || objectListTarget) && <div className="box-list-heading"><strong>物件標注</strong><span>{boxes.length} 個矩形</span></div>}
    {studio && labelCounts.size > 0 && <details className="canvas-class-visibility">
      <summary>類別顯示<span>{activeSoloLabel ?? `${labelCounts.size - [...labelCounts.keys()].filter((label) => hiddenLabels.has(label)).length} / ${labelCounts.size}`}</span></summary>
      <ul>
        {[...labelCounts].map(([label, count]) => <li key={label}>
          <label>
            <input type="checkbox" aria-label={`顯示「${label}」`} checked={isVisibleLabel(label)}
              disabled={!showAnnotations || activeSoloLabel !== null} onChange={() => toggleClassVisibility(label)} />
            <span className="class-swatch" aria-hidden="true" style={{ backgroundColor: labelColor(label).stroke }} />
            <span className="canvas-class-name" title={label}>{label}</span>
            <span className="canvas-class-count">{count}</span>
          </label>
          <button type="button" className="quiet-button" aria-label={`只顯示「${label}」`} aria-pressed={activeSoloLabel === label}
            disabled={!showAnnotations} onClick={() => {
              setSoloLabel(activeSoloLabel === label ? null : label);
              lastOverlapClick.current = null;
            }}>只顯示</button>
        </li>)}
      </ul>
    </details>}
    <div className="box-list" aria-label="標注框清單">
      {boxes.map((box, index) => {
        const hidden = studio && !isVisibleLabel(box.label);
        return <div className={`box-row ${index === selected ? "selected" : ""}`} data-hidden={hidden || undefined} key={`${index}-${box.x}-${box.y}`}>
          <button className="box-select" aria-label={`選取第 ${index + 1} 個框選`} aria-pressed={index === selected}
            disabled={studio && (!showAnnotations || hidden)} onClick={() => { lastOverlapClick.current = null; setSelected(index); }}
            type="button">{String(index + 1).padStart(2, "0")}</button>
          {studio && <span className="class-swatch" aria-hidden="true" style={{ backgroundColor: labelColor(box.label).stroke }} />}
          <select aria-label={`第 ${index + 1} 個框選類別`} value={box.label} onChange={(event) => changeLabel(index, event.target.value)} disabled={editingDisabled || hidden}>
            {[...new Set([box.label, ...labels])].map((label) => <option key={label}>{label}</option>)}
          </select>
          <span className="box-coordinates">{Math.round(box.width)} × {Math.round(box.height)}</span>
          <button className="icon-button danger-text" aria-label={`刪除第 ${index + 1} 個框選`} disabled={editingDisabled || hidden} onClick={() => {
            commit(boxes);
            setSelected(-1);
            emit(boxes.filter((_item, row) => row !== index));
          }} type="button">×</button>
        </div>;
      })}
    </div>
    {objectListTarget && boxes.length === 0 && <p className="annotation-object-empty">{editingDisabled ? "尚無矩形。" : "在畫布上拖曳新增矩形。"}</p>}
    {studio && showAnnotations && selectedBox && <div className="annotation-object-geometry" role="group" aria-label="選取框位置與尺寸">
      <span><small>X</small>{Math.round(selectedBox.x)}</span><span><small>Y</small>{Math.round(selectedBox.y)}</span>
      <span><small>W</small>{Math.round(selectedBox.width)}</span><span><small>H</small>{Math.round(selectedBox.height)}</span>
      <button type="button" className="text-action" onClick={() => canvasRef.current?.focus()}>聚焦畫布</button>
    </div>}
  </div>;
  const panning = panMode || spacePan;

  return (
    <section className="canvas-panel" aria-label="圖片標注編輯器">
      <div className="canvas-toolbar" aria-label="畫布工具">
        <div className="canvas-edit-controls">
          <div className="tool-switch" role="group" aria-label="標注工具">
            <button className={!originalOnly && !panning && tool === "draw" ? "active" : ""} aria-pressed={!originalOnly && !panning && tool === "draw"} aria-keyshortcuts="B" title="框選 · B" onClick={() => chooseTool("draw")} disabled={editingDisabled} type="button"><span aria-hidden="true">▱</span> 框選 {studio && <kbd aria-hidden="true">B</kbd>}</button>
            <button className={!originalOnly && !panning && tool === "select" ? "active" : ""} aria-pressed={!originalOnly && !panning && tool === "select"} aria-keyshortcuts="V" title="選取 · V" onClick={() => chooseTool("select")} disabled={editingDisabled} type="button"><span aria-hidden="true">↖</span> 選取 {studio && <kbd aria-hidden="true">V</kbd>}</button>
            {studio && <button className={panning ? "active" : ""} aria-pressed={panning} aria-keyshortcuts="H" title="平移 · H 或按住空白鍵" onClick={togglePan} type="button"><span aria-hidden="true">✥</span> 平移 <kbd aria-hidden="true">H</kbd></button>}
          </div>
          <label className="label-picker">類別
            {studio && <span className="class-swatch" aria-hidden="true" style={{ backgroundColor: labelColor(activeLabel).stroke }} />}
            <select aria-label="目前類別" value={activeLabel} onChange={(event) => {
              chooseActiveLabel(event.target.value);
              if (studio) canvasRef.current?.focus({ preventScroll: true });
            }} disabled={editingDisabled}>
              {availableLabels.map((label) => <option key={label}>{label}</option>)}
            </select>
          </label>
          <div className="canvas-class-search" onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget)) updateClassQuery("");
          }}>
            <input ref={classSearchRef} type="search" role="combobox" aria-label="搜尋框選類別" aria-keyshortcuts="/"
              aria-autocomplete="list" aria-expanded={activeClassResult >= 0} aria-controls={activeClassResult >= 0 ? classResultsId : undefined}
              aria-activedescendant={activeClassResult >= 0 ? `${classResultsId}-${activeClassResult}` : undefined}
              placeholder="搜尋類別…" value={classQuery} onChange={(event) => updateClassQuery(event.target.value)}
              onKeyDown={onClassSearchKeyDown} disabled={editingDisabled} />
            {activeClassResult >= 0 ? <div ref={classResultsRef} className="canvas-class-results" id={classResultsId}
              role="listbox" aria-label="符合的框選類別">
              {matchingLabels.map((label, index) => <button type="button" role="option" tabIndex={-1} id={`${classResultsId}-${index}`}
                key={label} aria-selected={index === activeClassResult} disabled={editingDisabled}
                onMouseDown={(event) => event.preventDefault()} onClick={() => finishClassSearch(label)}>{label}</button>)}
            </div> : literalQuery && <div className="canvas-class-results"><p role="status">找不到符合的類別</p></div>}
          </div>
          {!studio && <>{centerAction}{cleanupAction}</>}
        </div>
        <div className="canvas-view-controls">
          <div className="canvas-history" role="group" aria-label="編輯歷程">
            <button className="quiet-button" aria-label="復原" title="復原 · Ctrl／⌘＋Z" onClick={undo} disabled={editingDisabled || !undoCount} type="button">↶</button>
            <button className="quiet-button" aria-label="重做" title="重做 · Ctrl／⌘＋Shift＋Z" onClick={redo} disabled={editingDisabled || !redoCount} type="button">↷</button>
          </div>
          <div className="zoom-controls" role="group" aria-label="影像縮放與平移">
            <button className="quiet-button" type="button" aria-label="縮小影像" title="縮小影像 · −" onClick={() => zoomAround(zoom * 0.9)}>−</button>
            <span aria-live="polite">{Math.round(zoom * 100)}%</span>
            <button className="quiet-button" type="button" aria-label="放大影像" title="放大影像 · ＋" onClick={() => zoomAround(zoom * 1.1)}>＋</button>
            <button className="quiet-button" type="button" title="顯示全圖 · F" onClick={fitImage}>全圖</button>
            {!studio && viewUtilities}
          </div>
          {studio ? <>{centerAction}<details className="canvas-view-menu">
            <summary>輔助</summary>
            <div>
              <div className="canvas-menu-grid" role="group" aria-label="影像檢視">
                <button className="quiet-button" aria-pressed={!originalOnly} onClick={() => chooseView(false)} type="button">標注結果</button>
                <button className="quiet-button" aria-pressed={originalOnly} onClick={() => chooseView(true)} type="button">原圖</button>
                <button className="quiet-button canvas-menu-wide" aria-pressed={enhance && !originalOnly} aria-keyshortcuts="C"
                  disabled={originalOnly || !imageUrl} onClick={() => setEnhance((current) => !current)} type="button">強化對比與飽和度</button>
              </div>
              {viewUtilities}{overlayControls}
              <div className="canvas-menu-grid" role="group" aria-label="選框與圖層">
                <button className="quiet-button" aria-label="選取上一個框" title="選取上一個框 · [" disabled={!canCycle} onClick={() => cycleSelection(-1)} type="button">上一框</button>
                <button className="quiet-button" aria-label="選取下一個框" title="選取下一個框 · ]" disabled={!canCycle} onClick={() => cycleSelection(1)} type="button">下一框</button>
                <button className="quiet-button" title="移到最底層 · Ctrl／⌘＋[" disabled={editingDisabled || selected <= 0} onClick={() => moveLayer(false)} type="button">移到最底層</button>
                <button className="quiet-button" title="移到最上層 · Ctrl／⌘＋]" disabled={editingDisabled || selected < 0 || selected === boxes.length - 1} onClick={() => moveLayer(true)} type="button">移到最上層</button>
              </div>
              {cleanupAction}
            </div>
          </details></> : overlayControls}
        </div>
      </div>
      <div
        ref={frameRef}
        className={`canvas-frame canvas-viewport${zoom > 1 ? " zoomed" : ""}${panning ? " pan-mode" : ""}`}
      >
        {dimensions.width > 0 ? (
          <canvas
            ref={canvasRef}
            aria-label={showAnnotations ? "圖片與標注框" : "原始影像"}
            aria-describedby={hintId}
            className={!originalOnly && tool === "draw" ? "annotation-canvas draw-mode" : "annotation-canvas"}
            width={dimensions.width}
            height={dimensions.height}
            style={fitSize.width && fitSize.height ? {
              width: fitSize.width * zoom,
              height: fitSize.height * zoom,
              maxWidth: "none",
              maxHeight: "none",
            } : undefined}
            onPointerDown={pointerDown}
            onPointerMove={pointerMove}
            onPointerLeave={leaveImage}
            onPointerUp={pointerUp}
            onPointerCancel={(event) => cancelPointer(event.pointerId)}
            onLostPointerCapture={(event) => cancelPointer(event.pointerId)}
            onKeyDown={onKeyDown}
            onKeyUp={(event) => { if (event.key === " ") releaseSpacePan(); }}
            onBlur={() => { releaseSpacePan(); cancelPointer(); }}
            tabIndex={0}
          />
        ) : <div className="image-loading">載入圖片中…</div>}
      </div>
      {studio && <div className="canvas-inspection-status">
        <span>{originalOnly ? "原圖檢視" : readOnly ? "唯讀" : panning ? "平移模式" : tool === "draw" ? "框選模式" : "選取模式"}</span>
        <span aria-hidden="true">X, Y <output ref={coordinateRef} aria-live="off">—</output> px</span>
      </div>}
      {objectListTarget ? createPortal(objectList, objectListTarget) : objectList}
      {!originalOnly && suggestionShapes && suggestionShapes.length > 0 && <p className="canvas-suggestions" role="status">{suggestionDemo
        ? "操作範例：紫色虛線為示範框，不會寫入標注。"
        : `模型預覽：${suggestionShapes.length} 個建議（紫色虛線，尚未套用）`}</p>}
      <p className="canvas-hint" id={hintId}>{originalOnly ? "切換到標注結果後可編輯。" : readOnly ? readOnlyMessage ?? "此外部任務已完成，標注內容為唯讀。" : <>
        <span className="canvas-pointer-help">拖曳框選，按住 Shift 可框選重疊物件。Ctrl／⌘＋滾輪縮放。</span>
        <span className="canvas-touch-help">拖曳框選。切換到平移可拖動影像。</span>
      </>}</p>
      <details className="canvas-shortcuts">
        <summary>畫布快捷鍵</summary>
        <dl>
          {studio && <>
            <div><dt>換圖與保存</dt><dd><kbd>P</kbd>／<kbd>N</kbd> 上一張／下一張 · <kbd>Shift＋N</kbd> 下一張待標注 · <kbd>Ctrl／⌘＋S</kbd> 保存</dd></div>
            <div><dt>整張影像分類</dt><dd><kbd>Shift＋1–9</kbd> 套用影像分類</dd></div>
          </>}
          <div><dt>框選類別</dt><dd><kbd>1–9</kbd> 指派類別 · <kbd>/</kbd> 搜尋 · <kbd>↑</kbd>／<kbd>↓</kbd> 選擇 · <kbd>Enter</kbd> 套用 · <kbd>Esc</kbd> 回到畫布</dd></div>
          <div><dt>工具與顯示</dt><dd><kbd>B</kbd> 框選 · <kbd>V</kbd> 選取 · <kbd>H</kbd> 平移 · <kbd>L</kbd> 標籤 · <kbd>X</kbd> 十字輔助線{studio && <> · <kbd>C</kbd> 對比強化</>}</dd></div>
          <div><dt>縮放與平移</dt><dd><kbd>＋</kbd>／<kbd>−</kbd> 縮放 · <kbd>F</kbd> 顯示全圖 · <kbd>Z</kbd> 放大選取框 · 按住<kbd>空白鍵</kbd>拖曳平移</dd></div>
          {studio && <div><dt>重疊框</dt><dd><kbd>[</kbd> 或 <kbd>]</kbd> 切換選框 · <kbd>Ctrl／⌘＋[</kbd> 或 <kbd>]</kbd> 移到最底層或最上層 · 重複點擊同一處可輪選</dd></div>}
          <div><dt>微調框選</dt><dd>方向鍵移動 · <kbd>Alt</kbd>＋方向鍵調整大小 · 按住 <kbd>Shift</kbd> 加速 · <kbd>Alt</kbd> 拖曳把手可對稱縮放</dd></div>
          <div><dt>編輯</dt><dd><kbd>Esc</kbd> 取消拖曳 · <kbd>Delete</kbd> 刪除 · <kbd>Ctrl／⌘＋Z</kbd> 復原 · <kbd>Ctrl／⌘＋Shift＋Z</kbd> 重做</dd></div>
        </dl>
      </details>
    </section>
  );
}
