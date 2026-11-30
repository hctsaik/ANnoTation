import { useEffect, useId, useRef, useState, type KeyboardEvent, type PointerEvent, type WheelEvent } from "react";
import { clampBox, rectangleToBox, replaceRectangles, type Box } from "./annotationModel";
import type { Annotation, Shape } from "./types";
import "./annotation-canvas-tools.css";

type Props = {
  itemKey: string;
  imageUrl: string;
  annotation: Annotation;
  labels: string[];
  readOnly?: boolean;
  readOnlyMessage?: string;
  showStoredShapes?: boolean;
  suggestionShapes?: Shape[];
  suggestionDemo?: boolean;
  onChange: (value: Annotation) => void;
};

type Gesture = {
  kind: "draw" | "move" | "resize";
  index: number;
  startX: number;
  startY: number;
  original?: Box;
  handle?: ResizeHandle;
  symmetric?: boolean;
  before: Box[];
};

type ResizeHandle = "n" | "ne" | "e" | "se" | "s" | "sw" | "w" | "nw";

const MIN_SIZE = 3;
const DEFAULT_LABELS = ["object"];
const tinyBox = ({ width, height }: Box) => width < MIN_SIZE || height < MIN_SIZE;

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

export function AnnotationCanvas({ itemKey, imageUrl, annotation, labels, readOnly = false, readOnlyMessage, showStoredShapes = true, suggestionShapes, suggestionDemo = false, onChange }: Props) {
  const hintId = useId();
  const classResultsId = useId();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const frameRef = useRef<HTMLDivElement>(null);
  const imageRef = useRef<HTMLImageElement | null>(null);
  const gestureRef = useRef<Gesture | null>(null);
  const panRef = useRef<{ clientX: number; clientY: number; scrollLeft: number; scrollTop: number } | null>(null);
  const spaceDownRef = useRef(false);
  const undoRef = useRef<Box[][]>([]);
  const redoRef = useRef<Box[][]>([]);
  const guidePoint = useRef<{ x: number; y: number } | null>(null);
  const guideFrame = useRef<number | null>(null);
  const [boxes, setBoxes] = useState<Box[]>(() => annotation.shapes.map(rectangleToBox).filter((box): box is Box => box !== null));
  const [selected, setSelected] = useState(-1);
  const [activeLabel, setActiveLabel] = useState(labels[0] ?? "object");
  const [dimensions, setDimensions] = useState({ width: annotation.imageWidth ?? 0, height: annotation.imageHeight ?? 0 });
  const [tool, setTool] = useState<"draw" | "select">("draw");
  const [zoom, setZoom] = useState(1);
  const [panMode, setPanMode] = useState(false);
  const [fitSize, setFitSize] = useState({ width: 0, height: 0 });
  const [undoCount, setUndoCount] = useState(0);
  const [redoCount, setRedoCount] = useState(0);
  const [classQuery, setClassQuery] = useState("");
  const [showLabels, setShowLabels] = useState(true);
  const [crosshair, setCrosshair] = useState(false);
  const availableLabels = labels.length ? labels : DEFAULT_LABELS;
  const literalQuery = classQuery.trim().toLocaleLowerCase();
  const matchingLabels = literalQuery
    ? availableLabels.filter((label) => label.toLocaleLowerCase().includes(literalQuery))
    : [];

  useEffect(() => {
    const image = new Image();
    image.onload = () => {
      imageRef.current = image;
      setDimensions({ width: image.naturalWidth, height: image.naturalHeight });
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
    paint();
    return () => {
      if (guideFrame.current !== null) cancelAnimationFrame(guideFrame.current);
      guideFrame.current = null;
    };
  }, [boxes, selected, dimensions, annotation, showStoredShapes, suggestionShapes, suggestionDemo, showLabels, crosshair]);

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
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
    for (const shape of showStoredShapes ? annotation.shapes : []) {
      if (shape.shape_type === "rectangle" || !Array.isArray(shape.points) || shape.points.length < 2) continue;
      ctx.beginPath();
      shape.points.forEach(([x, y], index) => index === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y));
      if (shape.shape_type === "polygon") ctx.closePath();
      ctx.strokeStyle = "#f4a340";
      ctx.lineWidth = Math.max(2, canvas.width / 700);
      ctx.stroke();
    }
    (showStoredShapes ? boxes : []).forEach((box, index) => {
      ctx.lineWidth = Math.max(2, canvas.width / 700);
      ctx.strokeStyle = index === selected ? "#f0643b" : "#2da585";
      ctx.fillStyle = index === selected ? "rgba(240,100,59,.12)" : "rgba(45,165,133,.10)";
      ctx.fillRect(box.x, box.y, box.width, box.height);
      ctx.strokeRect(box.x, box.y, box.width, box.height);
      if (showLabels) {
        const fontSize = Math.max(14, canvas.width / 90);
        ctx.font = `600 ${fontSize}px Inter, sans-serif`;
        const caption = `${box.label}${box.score == null ? "" : ` ${(box.score * 100).toFixed(0)}%`}`;
        const captionWidth = ctx.measureText(caption).width + 12;
        ctx.fillStyle = index === selected ? "#f0643b" : "#2da585";
        ctx.fillRect(box.x, Math.max(0, box.y - fontSize - 8), captionWidth, fontSize + 8);
        ctx.fillStyle = "#fff";
        ctx.fillText(caption, box.x + 6, Math.max(fontSize, box.y - 6));
      }
      if (index === selected) {
        const handle = Math.max(8, canvas.width / 130);
        ctx.fillStyle = "#fff";
        ctx.strokeStyle = "#f0643b";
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
    if (suggestionShapes?.length) {
      ctx.save();
      const fontSize = Math.max(14, canvas.width / 80);
      ctx.font = `600 ${fontSize}px Inter, sans-serif`;
      ctx.strokeStyle = "#9265ee";
      ctx.lineWidth = Math.max(3, canvas.width / 500);
      ctx.setLineDash([8, 5]);
      for (const shape of suggestionShapes) {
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
          const captionWidth = ctx.measureText(caption).width + 12;
          const x = Math.max(0, Math.min(first[0], canvas.width - captionWidth));
          const y = Math.max(0, first[1] - fontSize - 8);
          ctx.fillStyle = "#5c388c";
          ctx.fillRect(x, y, captionWidth, fontSize + 8);
          ctx.fillStyle = "#fff";
          ctx.fillText(caption, x + 6, y + fontSize + 1);
        }
      }
      ctx.restore();
    }
    if (crosshair && guidePoint.current) {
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
    if (readOnly) return;
    setBoxes(next);
    onChange(replaceRectangles(annotation, next));
  }

  function commit(before: Box[]) {
    undoRef.current = [...undoRef.current.slice(-49), before];
    redoRef.current = [];
    setUndoCount(undoRef.current.length);
    setRedoCount(0);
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
    const tolerance = Math.max(8, dimensions.width / 260 + 5);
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

  function zoomAround(nextZoom: number, clientX?: number, clientY?: number) {
    const frame = frameRef.current;
    const canvas = canvasRef.current;
    const next = Math.max(0.25, Math.min(8, nextZoom));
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
    requestAnimationFrame(() => {
      frame.scrollLeft = imageX * fitSize.width * next - localX;
      frame.scrollTop = imageY * fitSize.height * next - localY;
    });
  }

  function fitImage() {
    setZoom(1);
    if (frameRef.current) {
      frameRef.current.scrollLeft = 0;
      frameRef.current.scrollTop = 0;
    }
  }

  function zoomToSelected() {
    const frame = frameRef.current;
    const box = boxes[selected];
    if (!frame || !box || !dimensions.width || !fitSize.width) return;
    const fitScale = fitSize.width / dimensions.width;
    const targetZoom = Math.min(
      8,
      Math.max(1, Math.min(
        frame.clientWidth / Math.max(1, box.width * fitScale * 1.15),
        frame.clientHeight / Math.max(1, box.height * fitScale * 1.15),
      )),
    );
    setZoom(targetZoom);
    requestAnimationFrame(() => {
      frame.scrollLeft = (box.x + box.width / 2) * fitScale * targetZoom - frame.clientWidth / 2;
      frame.scrollTop = (box.y + box.height / 2) * fitScale * targetZoom - frame.clientHeight / 2;
    });
  }

  function wheelZoom(event: WheelEvent<HTMLDivElement>) {
    event.preventDefault();
    zoomAround(zoom * (event.deltaY < 0 ? 1.1 : 0.9), event.clientX, event.clientY);
  }

  function pointerDown(event: PointerEvent<HTMLCanvasElement>) {
    if (!dimensions.width || !dimensions.height) return;
    if (panMode || spaceDownRef.current || event.button === 1) {
      clearGuide();
      event.currentTarget.focus();
      event.preventDefault();
      event.currentTarget.setPointerCapture(event.pointerId);
      if (frameRef.current) {
        panRef.current = {
          clientX: event.clientX,
          clientY: event.clientY,
          scrollLeft: frameRef.current.scrollLeft,
          scrollTop: frameRef.current.scrollTop,
        };
      }
      return;
    }
    if (readOnly) return;
    event.currentTarget.focus();
    event.currentTarget.setPointerCapture(event.pointerId);
    const { x, y } = coords(event);
    const selectedBox = boxes[selected];
    const selectedHandle = selectedBox ? resizeHandleAt(selectedBox, x, y) : null;
    if (selectedBox && selectedHandle) {
      gestureRef.current = {
        kind: "resize", index: selected, handle: selectedHandle,
        startX: x, startY: y, original: selectedBox, symmetric: event.altKey, before: boxes,
      };
      return;
    }
    let hit = -1;
    for (let index = boxes.length - 1; index >= 0; index -= 1) {
      const box = boxes[index];
      if (x >= box.x && x <= box.x + box.width && y >= box.y && y <= box.y + box.height) {
        hit = index;
        break;
      }
    }
    const current = hit >= 0 ? boxes[hit] : undefined;
    if (current) {
      setSelected(hit);
      gestureRef.current = { kind: "move", index: hit, startX: x, startY: y, original: current, before: boxes };
    } else if (tool === "draw") {
      const next = [...boxes, { x, y, width: 0, height: 0, label: activeLabel }];
      setSelected(next.length - 1);
      gestureRef.current = { kind: "draw", index: next.length - 1, startX: x, startY: y, before: boxes };
      setBoxes(next);
    } else {
      setSelected(-1);
    }
  }

  function pointerMove(event: PointerEvent<HTMLCanvasElement>) {
    const pan = panRef.current;
    if (pan && frameRef.current) {
      frameRef.current.scrollLeft = pan.scrollLeft - (event.clientX - pan.clientX);
      frameRef.current.scrollTop = pan.scrollTop - (event.clientY - pan.clientY);
      return;
    }
    const gesture = gestureRef.current;
    if (readOnly || (!gesture && !crosshair)) return;
    const point = coords(event);
    if (crosshair) guidePoint.current = point;
    if (!gesture) {
      scheduleGuidePaint();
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
    setBoxes(next);
  }

  function pointerUp() {
    if (panRef.current) {
      panRef.current = null;
      return;
    }
    if (readOnly) {
      cancelPointer();
      return;
    }
    const gesture = gestureRef.current;
    if (!gesture) return;
    gestureRef.current = null;
    const next = [...boxes];
    if (gesture.kind === "draw") {
      const box = next[gesture.index];
      if (!box || box.width < MIN_SIZE || box.height < MIN_SIZE) {
        setBoxes(gesture.before);
        setSelected(-1);
        return;
      }
    } else if (gesture.original && next[gesture.index] === gesture.original) {
      return;
    }
    commit(gesture.before);
    emit(next);
    if (selected >= next.length) setSelected(next.length - 1);
  }

  function cancelPointer() {
    if (gestureRef.current) {
      setBoxes(gestureRef.current.before);
      if (gestureRef.current.kind === "draw") setSelected(-1);
    }
    gestureRef.current = null;
    panRef.current = null;
    clearGuide();
  }

  function undo() {
    const previous = undoRef.current.pop();
    if (!previous) return;
    redoRef.current.push(boxes);
    setUndoCount(undoRef.current.length);
    setRedoCount(redoRef.current.length);
    setSelected(-1);
    emit(previous);
  }

  function redo() {
    const next = redoRef.current.pop();
    if (!next) return;
    undoRef.current.push(boxes);
    setUndoCount(undoRef.current.length);
    setRedoCount(redoRef.current.length);
    setSelected(-1);
    emit(next);
  }

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const target = event.target as HTMLElement;
    if (event.defaultPrevented || event.nativeEvent.isComposing || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName)) return;
    if (event.key === " ") {
      spaceDownRef.current = true;
      event.preventDefault();
      return;
    }
    if (event.key === "+" || event.key === "=") {
      event.preventDefault();
      zoomAround(zoom * 1.1);
      return;
    }
    if (event.key === "-") {
      event.preventDefault();
      zoomAround(zoom * 0.9);
      return;
    }
    if (event.key.toLowerCase() === "f" || event.key === "0") {
      event.preventDefault();
      fitImage();
      return;
    }
    if (event.key.toLowerCase() === "z" && !event.ctrlKey && !event.metaKey) {
      event.preventDefault();
      zoomToSelected();
      return;
    }
    if (readOnly) return;
    if (!event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
      const key = event.key.toLowerCase();
      const label = /^[1-9]$/.test(key) ? availableLabels[Number(key) - 1] : undefined;
      if (label) {
        event.preventDefault();
        assignLabel(label);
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
    }
    if (!event.ctrlKey && !event.metaKey && !event.altKey && ["b", "v"].includes(event.key.toLowerCase())) {
      event.preventDefault();
      setTool(event.key.toLowerCase() === "b" ? "draw" : "select");
      return;
    }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "z") {
      event.preventDefault();
      if (event.shiftKey) redo(); else undo();
    } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "y") {
      event.preventDefault();
      redo();
    } else if (selected >= 0 && ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) {
      event.preventDefault();
      const step = event.shiftKey ? 10 : 1;
      const dx = event.key === "ArrowLeft" ? -step : event.key === "ArrowRight" ? step : 0;
      const dy = event.key === "ArrowUp" ? -step : event.key === "ArrowDown" ? step : 0;
      const next = boxes.map((box, index) => {
        if (index !== selected) return box;
        const changed = event.altKey
          ? { ...box, width: Math.max(MIN_SIZE, box.width + dx), height: Math.max(MIN_SIZE, box.height + dy) }
          : { ...box, x: box.x + dx, y: box.y + dy };
        return clampBox(changed, dimensions.width, dimensions.height);
      });
      commit(boxes);
      emit(next);
    } else if ((event.key === "Delete" || event.key === "Backspace") && selected >= 0) {
      event.preventDefault();
      const next = boxes.filter((_box, index) => index !== selected);
      commit(boxes);
      setSelected(-1);
      emit(next);
    } else if (event.key === "Escape") {
      setSelected(-1);
    }
  }

  function onKeyUp(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === " ") spaceDownRef.current = false;
  }

  function changeLabel(index: number, label: string) {
    if (readOnly || !boxes[index] || boxes[index].label === label) return;
    const next = boxes.map((box, row) => row === index ? { ...box, label } : box);
    commit(boxes);
    emit(next);
  }

  function assignLabel(label: string) {
    if (readOnly || gestureRef.current) return;
    setActiveLabel(label);
    if (selected >= 0) changeLabel(selected, label);
  }

  function finishClassSearch(label?: string) {
    if (label) assignLabel(label);
    setClassQuery("");
    canvasRef.current?.focus({ preventScroll: true });
  }

  function toggleCrosshair() {
    guidePoint.current = null;
    setCrosshair((current) => !current);
  }

  function sweepTinyBoxes() {
    if (readOnly || gestureRef.current) return;
    const next = boxes.filter((box) => !tinyBox(box));
    if (next.length === boxes.length) return;
    commit(boxes);
    setSelected(-1);
    emit(next);
    canvasRef.current?.focus({ preventScroll: true });
  }

  function addCenteredBox() {
    if (readOnly || dimensions.width < MIN_SIZE || dimensions.height < MIN_SIZE) return;
    const width = Math.max(MIN_SIZE, Math.round(dimensions.width / 4));
    const height = Math.max(MIN_SIZE, Math.round(dimensions.height / 4));
    const box = { x: Math.floor((dimensions.width - width) / 2), y: Math.floor((dimensions.height - height) / 2), width, height, label: activeLabel };
    commit(boxes);
    setSelected(boxes.length);
    emit([...boxes, box]);
    canvasRef.current?.focus();
  }

  return (
    <section className="canvas-panel" aria-label="圖片標注編輯器">
      <div className="canvas-toolbar" aria-label="畫布工具">
        <div className="canvas-edit-controls">
          <div className="tool-switch" role="group" aria-label="標注工具">
            <button className={tool === "draw" ? "active" : ""} aria-pressed={tool === "draw"} aria-keyshortcuts="B" title="框選 · B" onClick={() => setTool("draw")} disabled={readOnly} type="button"><span aria-hidden="true">▱</span> 框選</button>
            <button className={tool === "select" ? "active" : ""} aria-pressed={tool === "select"} aria-keyshortcuts="V" title="選取 · V" onClick={() => setTool("select")} disabled={readOnly} type="button"><span aria-hidden="true">↖</span> 選取</button>
          </div>
          <label className="label-picker">類別
            <select aria-label="目前類別" value={activeLabel} onChange={(event) => setActiveLabel(event.target.value)} disabled={readOnly}>
              {availableLabels.map((label) => <option key={label}>{label}</option>)}
            </select>
          </label>
          <div className="canvas-class-search"
            onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setClassQuery(""); }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
              if (event.key === "Escape") {
                event.preventDefault();
                finishClassSearch();
              } else if (event.key === "Enter" && event.target instanceof HTMLInputElement) {
                event.preventDefault();
                if (matchingLabels[0]) finishClassSearch(matchingLabels[0]);
              }
            }}>
            <input type="search" aria-label="搜尋框選類別" aria-controls={literalQuery ? classResultsId : undefined}
              placeholder="搜尋類別…" value={classQuery} onChange={(event) => setClassQuery(event.target.value)} disabled={readOnly} />
            {literalQuery && <div className="canvas-class-results" id={classResultsId} role="group" aria-label="符合的框選類別">
              {matchingLabels.length
                ? matchingLabels.map((label) => <button type="button" key={label} disabled={readOnly}
                    onMouseDown={(event) => event.preventDefault()} onClick={() => finishClassSearch(label)}>{label}</button>)
                : <p role="status">找不到符合的類別</p>}
            </div>}
          </div>
          <button className="quiet-button centered-box-action" type="button" disabled={readOnly || !imageUrl} onClick={addCenteredBox}>新增置中框</button>
          <button className="quiet-button" type="button" disabled={readOnly || !boxes.some(tinyBox)} onClick={sweepTinyBoxes}
            title="移除任一邊短於 3 像素的框，可復原">清理小框</button>
        </div>
        <div className="canvas-view-controls">
          <div className="canvas-history" role="group" aria-label="編輯歷程">
            <button className="quiet-button" aria-label="復原" title="復原 · Ctrl／⌘＋Z" onClick={undo} disabled={readOnly || !undoCount} type="button">↶</button>
            <button className="quiet-button" aria-label="重做" title="重做 · Ctrl／⌘＋Shift＋Z" onClick={redo} disabled={readOnly || !redoCount} type="button">↷</button>
          </div>
          <div className="zoom-controls" role="group" aria-label="影像縮放與平移">
            <button className="quiet-button" type="button" aria-label="縮小影像" title="縮小影像 · −" onClick={() => zoomAround(zoom * 0.9)}>−</button>
            <span aria-live="polite">{Math.round(zoom * 100)}%</span>
            <button className="quiet-button" type="button" aria-label="放大影像" title="放大影像 · ＋" onClick={() => zoomAround(zoom * 1.1)}>＋</button>
            <button className="quiet-button" type="button" title="顯示全圖 · F" onClick={fitImage}>全圖</button>
            <button className="quiet-button" type="button" title="放大目前選取框 · Z" onClick={zoomToSelected} disabled={selected < 0}>選取框</button>
            <button className={`quiet-button ${panMode ? "active" : ""}`} type="button" title="開啟或關閉平移模式" aria-pressed={panMode} onClick={() => setPanMode((active) => !active)}>平移</button>
          </div>
          <div className="canvas-overlay-controls" role="group" aria-label="畫布輔助顯示">
            <button className="quiet-button" type="button" aria-pressed={showLabels} aria-keyshortcuts="L"
              onClick={() => setShowLabels((current) => !current)} disabled={readOnly}>顯示標籤</button>
            <button className="quiet-button" type="button" aria-pressed={crosshair} aria-keyshortcuts="X"
              onClick={toggleCrosshair} disabled={readOnly}>十字輔助線</button>
          </div>
        </div>
      </div>
      <div
        ref={frameRef}
        className={`canvas-frame${zoom > 1 ? " zoomed" : ""}${panMode ? " pan-mode" : ""}`}
        onKeyDown={onKeyDown}
        onKeyUp={onKeyUp}
        onBlur={() => { spaceDownRef.current = false; panRef.current = null; }}
        onWheel={wheelZoom}
      >
        {dimensions.width > 0 ? (
          <canvas
            ref={canvasRef}
            aria-label={showStoredShapes ? "圖片與標注框" : "原始影像"}
            aria-describedby={hintId}
            className={tool === "draw" ? "annotation-canvas draw-mode" : "annotation-canvas"}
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
            onPointerLeave={clearGuide}
            onPointerUp={pointerUp}
            onPointerCancel={cancelPointer}
            tabIndex={0}
          />
        ) : <div className="image-loading">載入圖片中…</div>}
      </div>
      <div className="box-list" aria-label="標注框清單">
        {boxes.map((box, index) => (
          <div className={`box-row ${index === selected ? "selected" : ""}`} key={`${index}-${box.x}-${box.y}`}>
            <button className="box-select" aria-label={`選取第 ${index + 1} 個框選`} aria-pressed={index === selected} onClick={() => { setSelected(index); canvasRef.current?.focus(); }} type="button">{String(index + 1).padStart(2, "0")}</button>
            <select aria-label={`第 ${index + 1} 個框選類別`} value={box.label} onChange={(event) => changeLabel(index, event.target.value)} disabled={readOnly}>
              {[...new Set([box.label, ...labels])].map((label) => <option key={label}>{label}</option>)}
            </select>
            <span className="box-coordinates">{Math.round(box.width)} × {Math.round(box.height)}</span>
            <button className="icon-button danger-text" aria-label={`刪除第 ${index + 1} 個框選`} disabled={readOnly} onClick={() => {
              commit(boxes);
              setSelected(-1);
              emit(boxes.filter((_item, row) => row !== index));
            }} type="button">×</button>
          </div>
        ))}
      </div>
      {suggestionShapes && suggestionShapes.length > 0 && <p className="canvas-suggestions" role="status">{suggestionDemo
        ? "操作範例：紫色虛線為示範框，不會寫入標注。"
        : `模型預覽：${suggestionShapes.length} 個建議（紫色虛線，尚未套用）`}</p>}
      <p className="canvas-hint" id={hintId}>{readOnly ? readOnlyMessage ?? "此外部任務已完成，標注內容為唯讀。" : "拖曳新增框選，或按「新增置中框」。選取後用方向鍵移動、Alt＋方向鍵調整大小。"}</p>
      <details className="canvas-shortcuts"><summary>畫布快捷鍵</summary><p>B 框選，V 選取，1–9 指派框選類別，L 切換標籤，X 切換十字輔助線。＋／− 縮放，F 顯示全圖，Z 放大選取框。按住空白鍵拖曳可平移。Shift 加速微調，Delete 刪除，Ctrl／⌘＋Z 復原，Ctrl／⌘＋Shift＋Z 重做。Alt 拖曳把手可對稱縮放。</p></details>
    </section>
  );
}
