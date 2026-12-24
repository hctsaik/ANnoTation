import { preferences } from "./preferences";
import { useToolbar } from "./WorkbenchPersonalization";
import { api, type Recipe } from "./api";
import { ShapeAttributes } from "./ShapeAttributes";
import { SamInteraction, type SamConnection, type SamTarget } from "./InlineSamPanel";
import { readLabelOrder, type StudioMode, type Region } from "./StudioControls";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent, type PointerEvent } from "react";
import { createPortal } from "react-dom";
import { defaultShortcuts, dispatchWorkbenchCommand, workbenchDigit, type WorkbenchShortcuts } from "./workbenchCommands";
import { boxToRectangle, clampBox, rectangleToBox, type Box } from "./annotationModel";
import { boxCorners, rotateBox, resizeObb, translate, hitTest, kindOf, offsetVertices, polygonVertices, validateGeometry } from "./shapeGeometry";
import {
  planPaste, type PasteTarget, type PasteMode, type VectorSnapshot, documentEditBlock, editBatch, labelEditBlock, pruneSelection, singleSelection, toggleSelection, translateBatch,
  type BatchAction, type BatchSelection,
} from "./batchEditing";
import {
  appendShapes, commitDocument, createEditorHistory, insertShape, redoDocument, removeShape, removeShapes,
  reorderShapes, replaceShape, undoDocument, type EditorDocument, type EditorHistory, type ShapeSelection,
} from "./editorDocument";
import { displayMask, encodeMask, tintMask, type DisplayMask } from "./maskBitmap";
import { commitMaskStroke, hitMask, maskFromShape, maskPoints, strokeMask, type MaskPoint } from "./maskEditing";
import type { Annotation, Shape } from "./types";
import "./annotation-canvas-tools.css";
import "./annotation-canvas-viewport.css";

import type { CanvasView } from "./types";

type Props = {
  fast?:boolean; automatic?:boolean;
  onQuickWork?:(action:"flag"|"confirm_negative")=>void;
  onFastModel?:()=>void;
  onQuickNext?:(forward:boolean)=>void;
  initialView?: CanvasView;
  initialShapeIndex?: number;
  onViewChange?: (view: CanvasView, label: string) => void;
  sam?: SamConnection;
  onOpenEnhancements?: () => void;
  displayRecipe?: { manifest: string; revision: string; recipe: Recipe; access?:import("./ExtensionPanel").ExtensionAccessList };
  studioMode?: StudioMode;
  region?: Region | null;
  onRegion?: (bounds: Region | null) => void;
  onSegment?: () => void;
  onPreviewImage?: () => void;
  segmentBlock?: string;
  itemKey: string;
  clipboard?: { manifestId: string; revision: string; snapshot: VectorSnapshot | null; onCopy: () => void; blocked?: boolean };
  shortcuts?: WorkbenchShortcuts;
  classificationCount?: number;
  imageUrl: string;
  annotation: Annotation;
  imageSize?: { width?: number | null; height?: number | null };
  labels: string[];
  lockedLabels?: ReadonlySet<string>;
  onLockedLabelsChange?: (labels: ReadonlySet<string>) => void;
  initialLabel?: string;
  onActiveLabelChange?: (label: string) => void;
  onHandoffBlockChange?: (reason: string) => void;
  qualityFocus?:{item:string;id:string};
  onDocumentOrderChange?: (ids: readonly string[]) => void;
  onSelectionChange?: (selection: ShapeSelection | null) => void;
  onGestureChange?: (active: boolean) => void;
  takeInitialFocus?: () => boolean;
  objectListTarget?: HTMLElement | null;
  studio?: boolean;
  readOnly?: boolean;
  interactionLocked?: boolean;
  readOnlyMessage?: string;
  showStoredShapes?: boolean;
  heatmap?:{manifest:string;preview:string};
  suggestionShapes?: Shape[];
  suggestionDemo?: boolean;
  suggestionReview?: import("./modelPreview").SuggestionReview;
  onChange: (value: Annotation) => void;
};

type Gesture = {
  pointerId: number;
  startX: number;
  startY: number;
  previousSelection: BatchSelection;
} & ({ kind: "roi" } | {
  kind: "mask";
  target: ObjectLayer | null;
  raster: DisplayMask | null;
  label: string;
  mode: "paint" | "erase";
  diameter: number;
  samples: MaskPoint[];
  encoding: boolean;
} | {
  kind: "draw" | "move" | "resize";
  index: number;
  original?: Box;
  latest?: Box;
  handle?: ResizeHandle;
  symmetric?: boolean;
} | {
  kind: "obb";
  object: ObjectLayer;
  corner: number | null;
} | {
  kind: "polygon";
  object: ObjectLayer;
  vertices: number[][];
  vertex: number | null;
  previousVertex: number | null;
  cycleOnClick?: { id: string; vertex: number | null };
  moved: boolean;
} | {
  kind: "group";
  source: EditorDocument;
  clickId: string;
  vertex: number | null;
  moved: boolean;
});

type RectangleLayer = Box & { id: string; source: Shape };
const primitiveLabels={point:"單點",line:"線段",circle:"圓形"};
type Primitive=keyof typeof primitiveLabels;
function primitive(kind?:string):kind is Primitive {
  return !!kind && Object.hasOwn(primitiveLabels,kind);
}
function geometryName(kind:ObjectLayer["kind"]) {
  return primitive(kind) ? primitiveLabels[kind] : kind==="obb" ? "旋轉框" : "多邊形";
}

type DrawingTool = Primitive | "roi" | "draw" | "polygon" | "select" | "mask-new" | "brush" | "erase";
type MaskGesture = Extract<Gesture, { kind: "mask" }>;

function maskSample(point: MaskPoint): MaskPoint {
  return { x: Math.floor(point.x) + 0.5, y: Math.floor(point.y) + 0.5 };
}

type ObjectLayer = {
  id: string;
  shape: Shape;
  kind: ReturnType<typeof kindOf>;
  boxIndex: number;
  anchor: { x: number; y: number; width: number; height: number } | null;
};

function outlineAnchor(points: Shape["points"],kind?:string) {
  if(kind==="circle") {
    const [[x,y],[a,b]]=points;
    const r=Math.hypot(a-x,b-y);
    return {x:x-r,y:y-r,width:2*r,height:2*r};
  }
  if (!Array.isArray(points) || !points.length) return null;
  let x = Infinity;
  let y = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (const point of points) {
    if (!Array.isArray(point) || point.length !== 2 || !point.every(Number.isFinite)) return null;
    x = Math.min(x, point[0]);
    y = Math.min(y, point[1]);
    right = Math.max(right, point[0]);
    bottom = Math.max(bottom, point[1]);
  }
  return { x, y, width: right - x, height: bottom - y };
}

// All display surfaces follow the document. Rectangle gestures use a separate
// index and cannot address an unsupported shape through a coincident slot.
function documentLayers(doc: EditorDocument, dimensions: { width: number; height: number }) {
  const layers: RectangleLayer[] = [];
  const objects: ObjectLayer[] = doc.annotation.shapes.map((shape, slot) => {
    const id = doc.shapeIds[slot];
    const kind = kindOf(shape, dimensions);
    const box = kind === "rectangle" ? rectangleToBox(shape) : null;
    const boxIndex = box ? layers.push({ ...box, id, source: shape }) - 1 : -1;
    return { id, shape, kind, boxIndex, anchor: box ?? outlineAnchor(shape.points,kind) };
  });
  return { layers, objects };
}

function objectDescription({ shape, kind }: ObjectLayer) {
  if (shape.mask != null || shape.mask_patch != null || shape.shape_type === "mask") return "遮罩 · 唯讀";
  if (primitive(kind)) return primitiveLabels[kind];
  if (kind === "obb") return "旋轉框";
  if (shape.shape_type === "rotation" || shape.flags?.annotation_obb === true) return "旋轉框 · 唯讀";
  if (kind === "polygon") return `多邊形 · ${polygonVertices(shape.points).length} 個頂點`;
  if (shape.shape_type === "rectangle" || shape.shape_type === "polygon") {
    return `${shape.shape_type === "rectangle" ? "矩形" : "多邊形"} · 唯讀，座標無效或超出影像`;
  }
  return `${shape.shape_type || "未知圖形"} · 唯讀，未支援`;
}

type ResizeHandle = "n" | "ne" | "e" | "se" | "s" | "sw" | "w" | "nw";

function zoomFraction(position: number, length: number, previous?: number) {
  if (!length) return 0.5;
  // A centered image can start half a CSS pixel off. Avoid multiplying that
  // offset by up to 40 when zooming through fractional viewport dimensions.
  if (Math.abs(position - length / 2) <= 0.55) return 0.5;
  if (previous !== undefined && Math.abs(previous * length - position) <= 0.55) return previous;
  return position / length;
}

function resizeHandles(box: Box): Array<[ResizeHandle, number, number]> {
  const midX = box.x + box.width / 2;
  const midY = box.y + box.height / 2;
  return [
    ["nw", box.x, box.y], ["n", midX, box.y], ["ne", box.x + box.width, box.y],
    ["e", box.x + box.width, midY], ["se", box.x + box.width, box.y + box.height],
    ["s", midX, box.y + box.height], ["sw", box.x, box.y + box.height],
    ["w", box.x, midY],
  ];
}

function SuggestedMask({shape}:{shape:Shape}) {
  const [layer,setLayer]=useState<DisplayMask>();
  const [failed,setFailed]=useState(false);
  useEffect(()=>{
    let live=true;
    setLayer(undefined);
    setFailed(false);
    const patch=maskFromShape(shape,Number.MAX_SAFE_INTEGER,Number.MAX_SAFE_INTEGER);
    if(patch) void displayMask(patch,"#9265ee").then(mask=>{if(live) setLayer(mask);}).catch(()=>{if(live) setFailed(true);});
    else setFailed(true);
    return ()=>{live=false;};
  },[shape]);
  if(failed) return <text x={shape.points[0]?.[0]} y={shape.points[0]?.[1]} stroke="none" fill="#b91c1c">遮罩預覽失敗</text>;
  return layer ? <><rect x={layer.x} y={layer.y} width={layer.width} height={layer.height} fill="none"/>
    <image className="suggestion-mask" x={layer.x} y={layer.y}
    width={layer.width} height={layer.height} href={layer.href} opacity={.55}
    style={{imageRendering:"pixelated",pointerEvents:"none"}}/></> : null;
}

function ShapeOutline({ shape, suggestion = false, pixel = 1 }: { shape: Shape; suggestion?: boolean; pixel?: number }) {
  if (suggestion && shape.shape_type==="mask") return <SuggestedMask shape={shape}/>;
  if (!outlineAnchor(shape.points) || shape.shape_type === "mask" || shape.mask != null || shape.mask_patch != null) return null;
  if (shape.shape_type === "rectangle") {
    const box = rectangleToBox(shape);
    return box && <rect x={box.x} y={box.y} width={box.width} height={box.height} />;
  }
  const [[x, y], edge] = shape.points;
  if (!edge) return <circle cx={x} cy={y} r={3 * pixel} />;
  if (shape.shape_type === "circle") return <circle cx={x} cy={y} r={Math.hypot(edge[0] - x, edge[1] - y)} />;
  const points = shape.points.map(([px, py]) => `${px},${py}`).join(" ");
  return suggestion || shape.shape_type === "polygon" || shape.shape_type === "rotation"
    ? <polygon points={points} /> : <polyline points={points} />;
}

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

const defaultEnhancement = { contrast: PREVIEW_CONTRAST, saturation: PREVIEW_SATURATION };
function readDisplayOptions(studio: boolean) {
  const defaults = { maskDiameter: 12, maskOpacity: 45, showLabels: true, crosshair: false };
  if (!studio) return defaults;
  try {
    const value = JSON.parse(preferences.getItem("annotation-canvas-display") ?? "{}");
    return {
      maskDiameter: Number.isInteger(value.maskDiameter) && value.maskDiameter >= 1 && value.maskDiameter <= 256 ? Number(value.maskDiameter) : 12,
      maskOpacity: Number.isInteger(value.maskOpacity) && value.maskOpacity >= 0 && value.maskOpacity <= 100 ? Number(value.maskOpacity) : 45,
      showLabels: value.showLabels !== false, crosshair: value.crosshair === true,
    };
  } catch { return defaults; }
}

function readEnhancement(key: string) {
  try {
    const { contrast, saturation } = JSON.parse(preferences.getItem(key) || "{}");
    if ([contrast, saturation].every(n => Number.isFinite(n) && n >= 0 && n <= 4)) return { contrast, saturation };
  } catch { /* Use the original preview settings. */ }
  return defaultEnhancement;
}

function regionBounds(gesture: Gesture, x: number, y: number): Region {
  return [Math.floor(Math.min(x, gesture.startX)), Math.floor(Math.min(y, gesture.startY)),
    Math.ceil(Math.max(x, gesture.startX)), Math.ceil(Math.max(y, gesture.startY))];
}

function makeEnhancedImage(image: HTMLImageElement, settings: typeof defaultEnhancement) {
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
      data[channel] = blend(mean, data[channel], settings.contrast);
    }
    const gray = luminance(data[index], data[index + 1], data[index + 2]);
    for (let channel = index; channel < index + 3; channel += 1) {
      data[channel] = blend(gray, data[channel], settings.saturation);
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

export function AnnotationCanvas(props: Props) {
  return <ImageEditor key={props.itemKey} {...props} />;
}

const EMPTY_LOCKS: ReadonlySet<string> = new Set();

function ClassLockIcon({ locked }: { locked: boolean }) {
  return <svg width="16" height="16" viewBox="0 0 20 20" aria-hidden="true" fill="none"
    stroke="currentColor" strokeWidth="1.7" strokeLinecap="round">
    <rect x="4" y="9" width="12" height="9" rx="2" />
    <path d={locked ? "M6 9V6a4 4 0 0 1 8 0v3" : "M6 9V6a4 4 0 0 1 8 0"} />
    <path d="M10 13v1.5" />
  </svg>;
}

function ImageEditor({ fast,automatic,onQuickWork,onQuickNext,onFastModel, initialView, initialShapeIndex, onViewChange, qualityFocus, heatmap, displayRecipe, onOpenEnhancements, sam, studioMode, region, onRegion, onSegment, onPreviewImage, segmentBlock, clipboard, shortcuts = defaultShortcuts, classificationCount = 0, itemKey, imageUrl, annotation, imageSize, labels, lockedLabels = EMPTY_LOCKS, onLockedLabelsChange, initialLabel, onActiveLabelChange, onHandoffBlockChange, onDocumentOrderChange, onSelectionChange, onGestureChange, takeInitialFocus, objectListTarget, studio = false, readOnly: documentReadOnly = false, interactionLocked = false, readOnlyMessage, showStoredShapes = true, suggestionShapes:incomingSuggestions, suggestionReview, suggestionDemo = false, onChange }: Props) {
  const readOnly = documentReadOnly || interactionLocked;
  const hintId = useId();
  const classResultsId = useId();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const classSearchRef = useRef<HTMLInputElement>(null);
  const classResultsRef = useRef<HTMLDivElement>(null);
  const coordinateRef = useRef<HTMLOutputElement>(null);
  const frameRef = useRef<HTMLDivElement>(null);
  const imageRef = useRef<HTMLImageElement | null>(null);
  const originalFrame = useRef<HTMLDivElement>(null);
  const comparisonArea = useRef<HTMLDivElement>(null);
  const [sideBySide, setSideBySide] = useState(false);
  const enhancedImageRef = useRef<CanvasImageSource | null>(null);
  const gestureRef = useRef<Gesture | null>(null);
  const lastOverlapClick = useRef<{ x: number; y: number; id: string } | null>(null);
  const firstEdgeClick = useRef<{ object: ObjectLayer; edge: number } | null>(null);
  const panRef = useRef<{ pointerId: number; clientX: number; clientY: number; scrollLeft: number; scrollTop: number } | null>(null);
  const spaceDownRef = useRef(false);
  const startView = useRef(initialView);
  const zoomRef = useRef(initialView?.zoom ?? 1);
  const zoomFrame = useRef<number | null>(null);
  const zoomAnchor = useRef<{ imageX: number; imageY: number; localX: number; localY: number } | null>(null);
  const guideRef = useRef<SVGGElement>(null);
  const polygonPreview = useRef<SVGPathElement>(null);
  const [polygonPoints, setPolygonPoints] = useState<number[][]>([]);
  const [editError, setEditError] = useState("");
  const draftingPolygon = polygonPoints.length > 0;
  const [history, setHistory] = useState(() => createEditorHistory(annotation));
  const doc = history.present;
  const inputRef = useRef(annotation);
  // Some LabelMe sidecars omit dimensions. The verified item still supplies
  // image bounds before the element's load event.
  const [dimensions, setDimensions] = useState({
    width: imageSize?.width ?? annotation.imageWidth ?? 0,
    height: imageSize?.height ?? annotation.imageHeight ?? 0,
  });
  const { layers, objects: storedObjects } = useMemo(() => documentLayers(doc, dimensions), [doc, dimensions]);
  const [groupPreview, setGroupPreview] = useState<ReturnType<typeof documentLayers> | null>(null);
  const [draftBoxes, setDraftBoxes] = useState<Box[] | null>(null);
  const [polygonPreviewLayer, setPolygonPreviewLayer] = useState<ObjectLayer | null>(null);
  const boxes = draftBoxes ?? groupPreview?.layers ?? layers;
  const objects: ObjectLayer[] = boxes.length > layers.length
    ? [...storedObjects, { id: "draft", shape: boxToRectangle(boxes[layers.length]), kind: "rectangle",
        boxIndex: layers.length, anchor: boxes[layers.length] }]
    : polygonPreviewLayer ? storedObjects.map((object) => object.id === polygonPreviewLayer.id ? polygonPreviewLayer : object)
    : groupPreview?.objects ?? storedObjects;
  const decodedMasks = useRef(new WeakSet<Shape>());
  const maskPreview = useRef<SVGPathElement>(null);
  const maskCursor = useRef<SVGCircleElement>(null);
  const visibleTool = useToolbar();
  const [initialDisplay] = useState(() => readDisplayOptions(studio));
  const [maskDiameter, setMaskDiameter] = useState(initialDisplay.maskDiameter);
  const [showHeat,setShowHeat]=useState(true);
  const [heatOpacity,setHeatOpacity]=useState(40);
  const [heat,setHeat]=useState<{key:string;url?:string;error?:string}>();
  const heatKey=heatmap && JSON.stringify([heatmap.manifest,itemKey,heatmap.preview]);
  const heatLayer=heat && heat.key===heatKey && showHeat ? heat : undefined;
  useEffect(()=>{
    if(!heatmap || !heatKey || !showHeat) return;
    const controller=new AbortController();
    let url:string|undefined;
    setHeat(undefined);
    api.predictionHeatmap(heatmap.manifest,itemKey,heatmap.preview,controller.signal).then(blob=>{
      if(controller.signal.aborted) return;
      url=URL.createObjectURL(blob);
      setHeat({key:heatKey,url});
    }).catch(error=>{
      if(!controller.signal.aborted) setHeat({key:heatKey,error:error.message || "熱圖已失效，請重新預覽。"});
    });
    return ()=>{controller.abort();if(url) URL.revokeObjectURL(url);};
  },[heatKey,showHeat]);
  const [maskOpacity, setMaskOpacity] = useState(initialDisplay.maskOpacity);
  const [failedMasks, setFailedMasks] = useState(() => new Set<Shape>());
  const [maskLayers, setMaskLayers] = useState(() => new Map<Shape, DisplayMask>());
  const [rejected,reject]=useState<Shape[]>();
  const suggestionShapes=automatic&&rejected===incomingSuggestions?undefined:incomingSuggestions;
  const captionCount = objects.length + (suggestionShapes?.length ?? 0);
  const [batch, setBatch] = useState(() => singleSelection(
    initialShapeIndex === undefined ? null : doc.shapeIds[initialShapeIndex] ?? null));
  const selectedId = batch.primaryId;
  const multiple = batch.ids.size > 1;
  const [selectedVertex, setSelectedVertex] = useState<number | null>(null);
  function setObjectSelection(next: BatchSelection, vertex: number | null = null) {
    setBatch(next);
    setSelectedVertex(vertex);
    setEditError("");
  }
  function setSelectedId(id: string | null, vertex: number | null = null) {
    setObjectSelection(singleSelection(id), vertex);
  }
  const [selectionLost, setSelectionLost] = useState(false);
  function invalidateSelection() {
    if (selectedId) setSelectionLost(true);
    setSelectedId(null);
  }
  useLayoutEffect(() => {
    if (inputRef.current === annotation) return;
    inputRef.current = annotation;
    // A controlled parent passes our own edit back after onChange.
    if (annotation === doc.annotation) return;
    cancelPointer();
    setPolygonPoints([]);
    setEditError("");
    lastOverlapClick.current = null;
    invalidateSelection();
    setHistory(createEditorHistory(annotation));
  }, [annotation, doc.annotation]);
  const selected = boxes.length > layers.length ? layers.length : multiple ? -1 : layers.findIndex(({ id }) => id === selectedId);
  useLayoutEffect(() => {
    onDocumentOrderChange?.(doc.shapeIds);
  }, [doc.shapeIds, onDocumentOrderChange]);
  const [activeLabel, setActiveLabel] = useState(() => initialLabel && labels.includes(initialLabel) ? initialLabel : labels[0] ?? "object");
  const [tool, setTool] = useState<DrawingTool>(studioMode === "review" ? "select" : "draw");
  const outlines = useRef(new Map<string, SVGElement>());
  function registerOutline(id: string, element: SVGElement | null) {
    if (element) outlines.current.set(id, element);
    else outlines.current.delete(id);
  }
  const maskTool = tool === "mask-new" || tool === "brush" || tool === "erase";
  const [roiDraft, setRoiDraft] = useState<Region | null>(null);
  const roi = roiDraft ?? region;
  useEffect(() => {
    if (!studioMode) return;
    setTool(studioMode === "label" ? "draw" : "select");
    setPanMode(false);
  }, [studioMode]);
  const [zoom, setZoom] = useState(initialView?.zoom ?? 1);
  const [panMode, setPanMode] = useState(false);
  const [spacePan, setSpacePan] = useState(false);
  const [fitSize, setFitSize] = useState({ width: 0, height: 0 });
  const [, setCaptionScrollRevision] = useState(0);
  const [classQuery, setClassQuery] = useState("");
  const [classResultIndex, setClassResultIndex] = useState(0);
  const [showLabels, setShowLabels] = useState(initialDisplay.showLabels);
  const [crosshair, setCrosshair] = useState(initialDisplay.crosshair);
  useEffect(() => {
    if (studio && preferences.available) {
      preferences.setItem("annotation-canvas-display", JSON.stringify({ maskDiameter, maskOpacity, showLabels, crosshair }));
    }
  }, [studio, maskDiameter, maskOpacity, showLabels, crosshair]);
  const [hiddenLabels, setHiddenLabels] = useState<ReadonlySet<string>>(() => new Set());
  const [soloLabel, setSoloLabel] = useState<string | null>(null);
  const [originalOnly, setOriginalOnly] = useState(false);
  const [enhance, setEnhance] = useState(!!displayRecipe);
  const split = sideBySide && enhance && !originalOnly;
  useLayoutEffect(() => {
    if (!enhance || originalOnly) setSideBySide(false);
  }, [enhance, originalOnly]);
  const recipe = displayRecipe?.recipe;
  const previousRecipe = useRef(recipe);
  useLayoutEffect(() => {
    if (previousRecipe.current !== recipe) setEnhance(!!recipe);
    previousRecipe.current = recipe;
  }, [recipe]);
  const [retryPreview, setRetryPreview] = useState(0);
  const sequence = useRef(0);
  const [background, setBackground] = useState<{image?: HTMLImageElement; error?: string; converted?: boolean}>({});
  const useRecipe = enhance && !originalOnly && !!recipe?.steps.some(s=>s.enabled);
  const recipeManifest = displayRecipe?.manifest;
  const imageRevision = displayRecipe?.revision;
  const access = displayRecipe?.access;
  useLayoutEffect(() => {
    const number = ++sequence.current;
    setBackground({});
    if (!useRecipe || !recipe || !recipeManifest || !dimensions.width || !dimensions.height) return;
    const controller = new AbortController();
    const signal = controller.signal;
    let url: string | undefined;
    let image: HTMLImageElement | undefined;
    function release() {
      if (url) URL.revokeObjectURL(url);
      url = undefined;
    }
    function fail(error: string) {
      release();
      if (!signal.aborted) setBackground({error});
    }
    const timer = window.setTimeout(async () => {
      try {
        if (!imageRevision) throw new Error("無法確認原圖版本，請重新載入。");
        const data = await api.previewEnhancement(recipeManifest, itemKey, imageRevision, recipe, number, signal, ...(access ? [access] as const : [] as const));
        if (signal.aborted || number !== sequence.current) return;
        url = URL.createObjectURL(data.blob);
        const next = image = new Image();
        next.onload = () => {
          if (signal.aborted || number !== sequence.current) return;
          if (next.naturalWidth !== dimensions.width || next.naturalHeight !== dimensions.height) {
            return fail("強化結果尺寸與原圖不符。");
          }
          setBackground({image:next,converted:data.converted});
        };
        next.onerror = () => fail("無法讀取強化預覽。");
        next.src = url;
      } catch (reason) {
        fail(reason instanceof Error ? reason.message : "無法取得強化預覽。");
      }
    },150);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
      if (image) image.onload = image.onerror = null;
      release();
    };
  }, [recipeManifest, itemKey, imageRevision, imageUrl, recipe, dimensions.width, dimensions.height, useRecipe, retryPreview, access]);
  const [compare, setCompare] = useState(false);
  const preferenceKey = "annotation-studio:" + clipboard?.manifestId;
  const [settings, setSettings] = useState(() => readEnhancement(preferenceKey + ":enhancement"));
  function storePreference(key: string, value: unknown) {
    if (!clipboard) return;
    try { preferences.setItem(preferenceKey + key, JSON.stringify(value)); }
    catch { setEditError("偏好設定只能在此張影像使用，請檢查儲存空間。"); }
  }
  function adjustEnhancement(next: typeof defaultEnhancement) {
    enhancedImageRef.current = null;
    setSettings(next);
    storePreference(":enhancement", next);
    setEnhance(true);
  }
  const editingDisabled = readOnly || originalOnly || !showStoredShapes;
  const [paste, setPaste] = useState<{ snapshot: VectorSnapshot; target: PasteTarget; mode: PasteMode | null } | null>(null);
  const [samTarget, setSamTarget] = useState<SamTarget | null>(null);
  const [attributeTarget, setAttributeTarget] = useState<ObjectLayer | null>(null);
  const objectLocked = editingDisabled || draftingPolygon || !!paste || !!samTarget || !!attributeTarget;
  const showAnnotations = showStoredShapes && !originalOnly;
  const showOverlay = showAnnotations || (!originalOnly && Boolean(heatLayer?.url || suggestionShapes?.length));
  const displayPixel = dimensions.width / (fitSize.width * zoom || dimensions.width || 1) || 1;
  const availableLabels = labels.length ? labels : DEFAULT_LABELS;
  const [labelOrder, setLabelOrder] = useState(() => readLabelOrder(preferenceKey + ":order", availableLabels));
  const orderedLabels = useMemo(() => [...new Set([...labelOrder.filter(l => availableLabels.includes(l)), ...availableLabels])],
    [availableLabels, labelOrder]);
  const [recents, setRecents] = useState<string[]>(() => {
    try {
      const value = JSON.parse(preferences.getItem(preferenceKey + ":recent") || "[]");
      return Array.isArray(value) ? value.filter(l => availableLabels.includes(l)).slice(0, 3) : [];
    } catch { return []; }
  });
  function changeSlot(slot: number, label: string) {
    const order = orderedLabels.slice();
    const oldSlot = order.indexOf(label);
    if (oldSlot < 0) return;
    [order[slot], order[oldSlot]] = [order[oldSlot], order[slot]];
    setLabelOrder(order);
    storePreference(":order", order);
  }
  const literalQuery = classQuery.trim().toLocaleLowerCase();
  const matchingLabels = literalQuery
    ? availableLabels.filter((label) => label.toLocaleLowerCase().includes(literalQuery))
    : [];
  const activeClassResult = Math.min(classResultIndex, matchingLabels.length - 1);
  const labelCounts = new Map<string, number>();
  if (studio) {
    for (const { shape: { label } } of objects) labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1);
    for (const { label } of suggestionShapes ?? []) labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1);
    // Keep the unlock control available even on a blank neighbour.
    for (const label of lockedLabels) if (!labelCounts.has(label)) labelCounts.set(label, 0);
  }
  const activeSoloLabel = studio && soloLabel !== null && labelCounts.has(soloLabel) ? soloLabel : null;
  const isVisibleLabel = useCallback((label: string) =>
    activeSoloLabel !== null ? activeSoloLabel === label : !hiddenLabels.has(label), [activeSoloLabel, hiddenLabels]);
  const editPolicy = useMemo(() => ({ lockedLabels, isVisibleLabel, dimensions }), [lockedLabels, isVisibleLabel, dimensions]);
  const pasteTarget: PasteTarget = { ...dimensions, document: doc, manifestId: clipboard?.manifestId ?? "",
    itemKey, revision: clipboard?.revision ?? "", labels: availableLabels, lockedLabels, isVisibleLabel };
  const pasteBlocked = editingDisabled || !!clipboard?.blocked || paste?.snapshot !== clipboard?.snapshot;
  const originalPlan = paste && planPaste(paste.snapshot, pasteTarget, "original", paste.target);
  const differentSize = paste && (paste.snapshot.width !== dimensions.width || paste.snapshot.height !== dimensions.height);
  const scaledPlan = paste && differentSize ? planPaste(paste.snapshot, pasteTarget, "scale", paste.target) : null;
  const preview = paste?.mode === "original" ? originalPlan : paste?.mode === "scale" ? scaledPlan : null;
  const omittedFields = preview?.omittedFields ?? (originalPlan?.reason ? scaledPlan : originalPlan)?.omittedFields;
  function startPaste() {
    if (!clipboard?.snapshot || clipboard.blocked || objectLocked || gestureRef.current || panRef.current) return false;
    const { snapshot } = clipboard;
    setPaste({ snapshot, target: pasteTarget,
      mode: snapshot.width === dimensions.width && snapshot.height === dimensions.height ? "original" : null });
    canvasRef.current?.focus({ preventScroll: true });
  }

  function endPaste() {
    setPaste(null);
    canvasRef.current?.focus({ preventScroll: true });
  }

  function confirmPaste() {
    if (!paste?.mode || pasteBlocked) return;
    const checked = planPaste(paste.snapshot, pasteTarget, paste.mode, paste.target);
    if (checked.reason) return;
    const next = appendShapes(doc, checked.shapes);
    if (!commit(next)) return;
    const ids = next.shapeIds.slice(doc.shapeIds.length);
    setObjectSelection({ ids: new Set(ids), primaryId: ids.at(-1)! });
    setSelectionLost(false);
    endPaste();
  }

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
    function onStudioShortcut(event: WindowEventMap["keydown"]) {
      dispatchWorkbenchCommand(event, { shortcuts, gesture: Boolean(gestureRef.current || panRef.current || draftingPolygon || paste) }, (command) => {
        // The user may have moved focus to a toolbar button while drawing.
        if (command === "cancelGesture" && (draftingPolygon || paste)) return cancelCanvasGesture();
        if (command !== "toggleEnhancement") return false;
        setEnhance((current) => !current);
      });
    }
    window.addEventListener("keydown", onStudioShortcut);
    return () => window.removeEventListener("keydown", onStudioShortcut);
  }, [studio, originalOnly, imageUrl, shortcuts, draftingPolygon, panMode, paste]);

  const labelColor = useCallback((label: string) => {
    const index = availableLabels.indexOf(label);
    const slot = index < 0
      ? Array.from(label).reduce((sum, character) => (sum * 31 + character.charCodeAt(0)) % LABEL_COLORS.length, 0)
      : index % LABEL_COLORS.length;
    return LABEL_COLORS[slot];
  }, [availableLabels]);

  useEffect(() => {
    let cancelled = false;
    async function loadMasks() {
      const next = new Map<Shape, DisplayMask>();
      const failed = new Set<Shape>();
      for (const { shape } of storedObjects) {
        if (shape.shape_type !== "mask" || !dimensions.width || !dimensions.height) continue;
        const patch = maskFromShape(shape, dimensions.width, dimensions.height);
        if (!patch || shape.mask_patch != null) { failed.add(shape); continue; }
        const color = labelColor(shape.label).stroke;
        const cached = maskLayers.get(shape);
        try {
          next.set(shape, cached?.color === color ? cached : await displayMask(patch, color));
          decodedMasks.current.add(shape);
        } catch { failed.add(shape); }
        if (cancelled) return;
      }
      if (failed.size !== failedMasks.size || [...failed].some(s => !failedMasks.has(s))) setFailedMasks(failed);
      if (next.size !== maskLayers.size || [...next].some(([s, m]) => maskLayers.get(s) !== m)) setMaskLayers(next);
    }
    void loadMasks();
    return () => { cancelled = true; };
  }, [storedObjects, dimensions, labelColor, maskLayers, failedMasks]);

  useEffect(() => {
    const image = new Image();
    image.onload = () => {
      imageRef.current = image;
      enhancedImageRef.current = null;
      // Always trigger the first paint, even when the item already had dimensions.
      setDimensions({ width: image.naturalWidth, height: image.naturalHeight });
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

  const positionListener = useRef(onViewChange);
  useLayoutEffect(() => { positionListener.current = onViewChange; });
  function publishView() {
    const frame = frameRef.current;
    if (!frame || !studio || !imageRef.current || !fitSize.width) return;
    const ratio = (value: number, max: number) => max > 0 ? Math.max(0, Math.min(1, value / max)) : 0.5;
    positionListener.current?.({
      zoom: zoomRef.current,
      x: ratio(frame.scrollLeft, frame.scrollWidth - frame.clientWidth),
      y: ratio(frame.scrollTop, frame.scrollHeight - frame.clientHeight),
    }, activeLabel);
  }
  useEffect(() => {
    const id = requestAnimationFrame(publishView);
    return () => cancelAnimationFrame(id);
  }, [zoom, activeLabel, fitSize]);

  useEffect(() => {
    const frame = frameRef.current;
    if (!frame || !dimensions.width || !dimensions.height) return;
    let reflowFrame = 0;
    let lastClientWidth = frame.clientWidth;
    let lastClientHeight = frame.clientHeight;
    let comparing = !!originalFrame.current;
    let centerX = 0.5, centerY = 0.5;
    let scrollRatioX = 0.5;
    let scrollRatioY = 0.5;
    const rememberScrollPosition = () => {
      if (frame.clientWidth !== lastClientWidth || frame.clientHeight !== lastClientHeight) return;
      const maxX = Math.max(0, frame.scrollWidth - frame.clientWidth);
      const maxY = Math.max(0, frame.scrollHeight - frame.clientHeight);
      centerX = maxX ? (frame.scrollLeft + frame.clientWidth / 2) / frame.scrollWidth : 0.5;
      centerY = maxY ? (frame.scrollTop + frame.clientHeight / 2) / frame.scrollHeight : 0.5;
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
        if (startView.current && frame.clientWidth && frame.clientHeight) {
          scrollRatioX = startView.current.x;
          scrollRatioY = startView.current.y;
          startView.current = undefined;
        }
        const changedMode = comparing !== !!originalFrame.current;
        comparing = !!originalFrame.current;
        frame.scrollLeft = changedMode ? centerX * frame.scrollWidth - frame.clientWidth / 2 : nextMaxX * scrollRatioX;
        frame.scrollTop = changedMode ? centerY * frame.scrollHeight - frame.clientHeight / 2 : nextMaxY * scrollRatioY;
        mirrorScroll();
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

  const selectable = useMemo(() => showStoredShapes ? storedObjects.filter(({ kind, shape }) =>
    (kind === "rectangle" || (studio && (kind === "polygon" || kind === "obb" || primitive(kind) || maskLayers.has(shape)))) && !labelEditBlock(shape.label, editPolicy)) : [],
  [showStoredShapes, storedObjects, studio, editPolicy, maskLayers]);
  const selectableIds = useMemo(() => new Set(selectable.map(({ id }) => id)), [selectable]);
  const selection = multiple ? undefined : selectable.find(({ id }) => id === selectedId);
  const selectedMask = selection && maskLayers.get(selection.shape);
  function beginSam() {
    if (objectLocked || multiple || primitive(selection?.kind) || selection?.kind === "obb" || (selectedId && !selection) || gestureRef.current) return;
    if (sam?.confirmStart && !sam.confirmStart()) return;
    const anchor = selection?.anchor;
    setSamTarget({ id: selection?.id, index: selection ? doc.shapeIds.indexOf(selection.id) : -1,
      label: selection?.shape.label ?? activeLabel, seed: !!selectedMask,
      bounds: anchor && !selectedMask ? [Math.floor(anchor.x), Math.floor(anchor.y),
        Math.ceil(anchor.x + anchor.width), Math.ceil(anchor.y + anchor.height)] : undefined });
  }
  function acceptSam(rendered: DisplayMask, mask: string) {
    if (!samTarget || samTarget.id !== selection?.id || multiple || readOnly ||
        (samTarget.id && doc.shapeIds[samTarget.index] !== samTarget.id)) return false;
    const fields = { mask, points: maskPoints(rendered), shape_type: "mask" };
    const next = samTarget.id ? replaceShape(doc, samTarget.id, fields)
      : insertShape(doc, { ...fields, label: samTarget.label, flags: {} });
    const id = samTarget.id ?? next.shapeIds[next.shapeIds.length - 1];
    const shape = next.annotation.shapes[next.shapeIds.indexOf(id)];
    decodedMasks.current.add(shape);
    if (!applyHistory(commitMaskStroke(history, next), samTarget.label)) return false;
    setMaskLayers(current => new Map(current).set(shape, rendered));
    setSelectedId(id);
    setTool("select");
    return true;
  }
  function toggleObject(id: string) {
    if (selectedMask || selectable.some(obj => obj.id === id && maskLayers.has(obj.shape))) return;
    if (objectLocked || !showAnnotations || gestureRef.current || panRef.current || !selectableIds.has(id)) return;
    lastOverlapClick.current = null;
    setSelectionLost(false);
    setObjectSelection(toggleSelection(batch, id, selectableIds));
  }
  function focusAfterPointerClick(event: MouseEvent<HTMLElement>) {
    // Keep keyboard activation on the checkbox for Space/Tab, but resume canvas shortcuts after a click.
    if (event.detail > 0) canvasRef.current?.focus({ preventScroll: true });
  }
  function clearSelection() {
    if (gestureRef.current || panRef.current || draftingPolygon) return;
    lastOverlapClick.current = null;
    setSelectionLost(false);
    setSelectedId(null);
    canvasRef.current?.focus({ preventScroll: true });
  }
  const vertices = selection && (selection.kind === "polygon" || primitive(selection.kind))
    ? polygonPreviewLayer?.shape.points ?? (selection.kind==="polygon" ? polygonVertices(selection.shape.points) : selection.shape.points) : null;
  useLayoutEffect(() => {
    const gesture = gestureRef.current;
    if (gesture?.kind === "mask" && (editingDisabled || !showAnnotations || multiple ||
        (gesture.target && gesture.target !== selection) || labelEditBlock(gesture.label, editPolicy))) {
      cancelPointer();
    }
    if ((gesture?.kind === "polygon" || gesture?.kind === "obb") && (editingDisabled || !showAnnotations || gesture.object !== selection)) {
      cancelPointer();
    }
    if (gesture?.kind === "group" && (editingDisabled || !showAnnotations || gesture.source !== doc ||
        pruneSelection(gesture.previousSelection, selectableIds) !== gesture.previousSelection)) {
      cancelPointer();
    }
  }, [editingDisabled, showAnnotations, selection, doc, selectableIds, multiple, editPolicy]);
  useLayoutEffect(() => {
    const remaining = pruneSelection(batch, selectableIds);
    if (remaining !== batch) {
      lastOverlapClick.current = null;
      setSelectionLost(remaining.ids.size === 0);
      setObjectSelection(remaining);
    } else if (batch.ids.size) {
      setSelectionLost(false);
    }
  }, [batch, selectableIds]);
  useLayoutEffect(() => {
    onSelectionChange?.(batch.primaryId === null ? null : {
      id: batch.primaryId, ids: batch.ids,
      canHandoff: batch.ids.size === 1 && !primitive(selection?.kind) && selection?.kind !== "obb" && !selectedMask && !documentReadOnly && !originalOnly,
    });
  }, [batch, selection?.kind, selectedMask, documentReadOnly, originalOnly, onSelectionChange]);
  useLayoutEffect(() => {
    onHandoffBlockChange?.(samTarget ? "請先接受或取消 SAM 遮罩。" : originalOnly ? "原圖檢視中，請先切回標注結果。"
      : primitive(selection?.kind) ? "請選取一般矩形或多邊形再送往 Segmentation。"
      : selection?.kind === "obb" ? "旋轉框無法送往 Segmentation，請選取一般矩形或多邊形。"
      : selectionLost ? "選取已失效。請重新選取，或在畫布按 Esc 取消選取後送出整張。" : "");
  }, [originalOnly, selectionLost, selection?.kind, samTarget, onHandoffBlockChange]);

  // The bitmap stays at native resolution. Moving a shape or the cursor never redraws it.
  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    const image = imageRef.current;
    if (!canvas || !image || !dimensions.width || !dimensions.height) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    if (!recipe && enhance && !compare && !originalOnly && !enhancedImageRef.current) {
      enhancedImageRef.current = makeEnhancedImage(image, settings);
    }
    const preview = recipe ? background.image : enhancedImageRef.current;
    const pixels = enhance && !compare && !originalOnly ? preview ?? image : image;
    ctx.drawImage(pixels, 0, 0, canvas.width, canvas.height);
  }, [dimensions, originalOnly, enhance, compare, settings, recipe, background.image]);

  function clearGuide() {
    maskCursor.current?.removeAttribute("cx");
    maskCursor.current?.setAttribute("visibility", "hidden");
    guideRef.current?.removeAttribute("transform");
    polygonPreview.current?.removeAttribute("d");
    polygonPreview.current?.removeAttribute("data-snapped");
  }

  function canTarget(label: string) {
    const reason = labelEditBlock(label, editPolicy, label);
    if (reason) setEditError(reason);
    return !reason;
  }

  function applyHistory(next: EditorHistory, revealLabel?: string) {
    if (editingDisabled || gestureRef.current || next === history) return false;
    const reason = documentEditBlock(doc, next.present, { ...editPolicy, decodedMasks: decodedMasks.current }, revealLabel);
    if (reason) {
      setEditError(reason);
      return false;
    }
    setEditError("");
    if (revealLabel !== undefined) revealClass(revealLabel);
    setHistory(next);
    setDraftBoxes(null);
    lastOverlapClick.current = null;
    onChange(next.present.annotation);
    return true;
  }

  function commit(next: EditorDocument, revealLabel?: string) {
    return applyHistory(commitDocument(history, next), revealLabel);
  }

  function addShape(shape: Shape) {
    const next = insertShape(doc, shape);
    if (!commit(next, shape.label)) return false;
    setSelectedId(next.shapeIds[next.shapeIds.length - 1]);
    return true;
  }

  function nearPolygonStart({ x, y, scaleX, scaleY }: ReturnType<typeof coords>) {
    const first = polygonPoints[0];
    return first && Math.hypot((x - first[0]) * scaleX, (y - first[1]) * scaleY) <= (polygonPoints.length >= 3 ? 6 : 0);
  }

  function finishPolygon() {
    if (editingDisabled || !draftingPolygon || tool!=="polygon") return;
    const shape: Shape = { label: activeLabel, shape_type: "polygon", points: polygonPoints, flags: {} };
    const validation = validateGeometry(shape, dimensions);
    if (!validation.valid) {
      setEditError(validation.reason);
      return;
    }
    if (addShape(shape)) clearPolygonDraft();
  }

  function clearPolygonDraft() {
    setPolygonPoints([]);
    setEditError("");
    chooseTool("select");
  }

  function updateGeometry(index: number, box: Box) {
    const original = layers[index];
    // Apply edge displacements in the original vertex order. Reconstructing an
    // untouched edge from its width can change a fractional coordinate.
    const left = box.x - original.x;
    const top = box.y - original.y;
    const right = left + (box.width - original.width);
    const bottom = top + (box.height - original.height);
    const points = original.source.points.map(([x, y]) => [
      x + (x === original.x ? left : right),
      y + (y === original.y ? top : bottom),
    ]);
    commit(replaceShape(doc, original.id, { points }));
  }

  function deleteBox(index: number) {
    if (objectLocked || gestureRef.current || !layers[index]) return;
    const id = layers[index].id;
    if (commit(removeShape(doc, id)) && id === selectedId) invalidateSelection();
  }

  function updatePolygon(object: ObjectLayer, points: number[][], vertex: number | null) {
    const validation = validateGeometry({ ...object.shape, points }, dimensions);
    if (!validation.valid) {
      cancelPointer();
      setEditError(validation.reason);
      return;
    }
    if (gestureRef.current?.kind === "polygon") setGesture(null);
    lastOverlapClick.current = null;
    setSelectedId(object.id, vertex);
    commit(replaceShape(doc, object.id, { points }));
  }

  function applyBatch(action: BatchAction) {
    if (!multiple || objectLocked || !showAnnotations || gestureRef.current || panRef.current) return;
    // Recheck the current document and selection together, synchronously before committing.
    const result = editBatch(doc, batch.ids, action, { ...editPolicy, labels: availableLabels });
    if (result.reason) {
      setEditError(result.reason);
      return;
    }
    if (result.document !== doc && !commit(result.document)) return;
    if (action.type === "remove") invalidateSelection();
    else chooseActiveLabel(action.label);
    canvasRef.current?.focus({ preventScroll: true });
  }

  function deleteSelection() {
    if (multiple) return applyBatch({ type: "remove" });
    if (!selection || (!vertices && selection.kind !== "obb")) return deleteBox(selected);
    if (objectLocked || !showAnnotations || gestureRef.current) return;
    if (selection.kind==="polygon" && vertices && selectedVertex !== null) {
      const remaining = vertices.filter((_, index) => index !== selectedVertex);
      // Keep vertex editing active. A second Delete must never fall through to the whole shape.
      updatePolygon(selection, remaining, Math.min(selectedVertex, remaining.length - 1));
      return;
    }
    if (commit(removeShape(doc, selection.id))) invalidateSelection();
  }

  function cycleSelection(direction: -1 | 1) {
    const visible = selectable;
    const position = visible.findIndex(({ id }) => id === selectedId);
    lastOverlapClick.current = null;
    if (!showAnnotations || visible.length === 0) return;
    const next = position < 0
      ? direction > 0 ? 0 : visible.length - 1
      : (position + direction + visible.length) % visible.length;
    setSelectedId(visible[next].id);
  }

  // Keep the legacy rectangle-only ordering. A polygon can move past rectangles,
  // but protected imports always keep their own document slots.
  const layerOrder = primitive(selection?.kind) || selection?.kind === "polygon" || selection?.kind === "obb" ? selectable.filter(o => !maskLayers.has(o.shape)) : selectable.filter(({ kind }) => kind === "rectangle");
  const layerIndex = selection ? layerOrder.findIndex(({ id }) => id === selectedId) : -1;
  function moveLayer(front: boolean) {
    if (editingDisabled || layerIndex < 0 || !layerOrder[layerIndex] || gestureRef.current) return;
    const target = front ? layerOrder.length - 1 : 0;
    if (layerIndex === target) return;
    const ids = layerOrder.map(({ id }) => id);
    const [id] = ids.splice(layerIndex, 1);
    ids.splice(target, 0, id);
    commit(reorderShapes(doc, ids));
  }

  function revealClass(label: string) {
    if (activeSoloLabel !== null && activeSoloLabel !== label) setSoloLabel(label);
    if (hiddenLabels.has(label)) {
      const next = new Set(hiddenLabels);
      next.delete(label);
      setHiddenLabels(next);
    }
  }

  useLayoutEffect(()=>{
    if(!qualityFocus || qualityFocus.item!==itemKey || gestureRef.current || draftingPolygon) return;
    const target=storedObjects.find(o=>o.id===qualityFocus.id);
    if(!target) return;
    revealClass(target.shape.label);
    if(originalOnly) chooseView(false);
    if(target.kind!=="protected" && !lockedLabels.has(target.shape.label)) {
      chooseTool("select");
      setSelectedId(target.id);
    }
    const frame=requestAnimationFrame(()=>{
      const outline=outlines.current.get(target.id);
      if(!outline) { setEditError("無法繪製此物件，請檢查原標註。");return; }
      outline.scrollIntoView?.({block:"nearest",inline:"nearest"});
      outline.animate?.([{stroke:"#ff9800",strokeWidth:5},{stroke:"#ff9800",strokeWidth:2}],{duration:900});
    });
    return ()=>cancelAnimationFrame(frame);
  },[qualityFocus,itemKey]);

  function toggleClassLock(label: string) {
    if (!onLockedLabelsChange || objectLocked || !showAnnotations || gestureRef.current || panRef.current) return;
    const next = new Set(lockedLabels);
    if (next.has(label)) next.delete(label);
    else next.add(label);
    lastOverlapClick.current = null;
    setEditError("");
    onLockedLabelsChange(next);
  }

  function toggleClassVisibility(label: string) {
    const next = new Set(hiddenLabels);
    if (next.has(label)) next.delete(label);
    else next.add(label);
    setHiddenLabels(next);
    setEditError("");
    lastOverlapClick.current = null;
  }

  function chooseView(showOriginal: boolean) {
    if (showOriginal === originalOnly) return;
    cancelPointer();
    setEditError("");
    lastOverlapClick.current = null;
    setOriginalOnly(showOriginal);
  }

  function coords(event: MouseEvent<HTMLCanvasElement>, constrain = true) {
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return { x: 0, y: 0, scaleX: 0, scaleY: 0 };
    const scaleX = event.currentTarget.width / rect.width;
    const scaleY = event.currentTarget.height / rect.height;
    const x = (event.clientX - rect.left) * scaleX;
    const y = (event.clientY - rect.top) * scaleY;
    return {
      scaleX: 1 / scaleX, scaleY: 1 / scaleY,
      x: constrain ? Math.max(0, Math.min(event.currentTarget.width, x)) : x,
      y: constrain ? Math.max(0, Math.min(event.currentTarget.height, y)) : y,
    };
  }

  function rememberEdge(event: MouseEvent<HTMLCanvasElement>) {
    if (event.detail !== 1) return;
    firstEdgeClick.current = null;
    if (tool === "roi" || selection?.kind !== "polygon" || objectLocked || !showAnnotations || panMode || spaceDownRef.current || event.shiftKey) return;
    const hit = hitTest(selection.shape.points, coords(event));
    if (hit?.part === "edge") firstEdgeClick.current = { object: selection, edge: hit.index };
  }

  function insertVertex(event: MouseEvent<HTMLCanvasElement>) {
    // Pointer-down can cycle to a different overlapping object on the second click.
    const first = firstEdgeClick.current;
    firstEdgeClick.current = null;
    if (objectLocked || !showAnnotations || panMode || spaceDownRef.current || panRef.current || gestureRef.current ||
        event.button !== 0 || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey || tool === "polygon") return;
    const object = event.detail ? first?.object : selection;
    if (object?.kind !== "polygon" || !selectable.includes(object)) return;
    const hit = hitTest(object.shape.points, coords(event));
    if (hit?.part !== "edge" || (first && first.edge !== hit.index)) return;
    const points = polygonVertices(object.shape.points).slice();
    points.splice(hit.index + 1, 0, hit.projection);
    updatePolygon(object, points, hit.index + 1);
  }

  function resizeHandleAt(box: Box, x: number, y: number): ResizeHandle | null {
    const tolerance = studio ? 8 * displayPixel : Math.max(8, dimensions.width / 260 + 5);
    const hit = resizeHandles(box)
      .map(([name, handleX, handleY]) => ({ name, distance: Math.hypot(x - handleX, y - handleY) }))
      .filter((candidate) => candidate.distance <= tolerance)
      .sort((left, right) => left.distance - right.distance)[0];
    return hit?.name || null;
  }

  function mirrorScroll() {
    const original = originalFrame.current, editor = frameRef.current;
    if (!original || !editor) return;
    original.scrollLeft = editor.scrollLeft;
    original.scrollTop = editor.scrollTop;
  }

  function mirrorPointer(event: PointerEvent<HTMLDivElement>) {
    const target = event.currentTarget;
    const bounds = target.firstElementChild?.getBoundingClientRect();
    if (!bounds) return;
    const container = comparisonArea.current!;
    container.style.setProperty("--pointer-x", (event.clientX - bounds.left) + "px");
    container.style.setProperty("--pointer-y", (event.clientY - bounds.top) + "px");
  }

  // Restore the anchor as soon as React has resized the image. A later keydown
  // can arrive before requestAnimationFrame and would otherwise use stale scroll offsets.
  useLayoutEffect(() => {
    const anchor = zoomAnchor.current;
    const frame = frameRef.current;
    const canvas = canvasRef.current;
    if (!anchor || !frame || !canvas) return;
    const viewport = frame.getBoundingClientRect();
    const bounds = canvas.getBoundingClientRect();
    frame.scrollLeft += bounds.left - viewport.left + anchor.imageX * bounds.width - anchor.localX;
    frame.scrollTop += bounds.top - viewport.top + anchor.imageY * bounds.height - anchor.localY;
  }, [zoom]);

  useLayoutEffect(mirrorScroll, [split, zoom, fitSize]);
  const zoomAround = useCallback((nextZoom: number, clientX?: number, clientY?: number) => {
    const frame = frameRef.current;
    const canvas = canvasRef.current;
    const next = Math.max(0.25, Math.min(MAX_ZOOM, nextZoom));
    if (zoomRef.current === next) return;
    zoomRef.current = next;
    if (zoomFrame.current !== null) cancelAnimationFrame(zoomFrame.current);
    zoomFrame.current = null;
    if (!frame || !canvas || !fitSize.width || !fitSize.height) {
      setZoom(next);
      return;
    }
    const frameBounds = frame.getBoundingClientRect();
    const canvasBounds = canvas.getBoundingClientRect();
    const localX = clientX === undefined ? frameBounds.width / 2 : clientX - frameBounds.left;
    const localY = clientY === undefined ? frameBounds.height / 2 : clientY - frameBounds.top;
    const imageX = zoomFraction(localX + frameBounds.left - canvasBounds.left, canvasBounds.width, zoomAnchor.current?.imageX);
    const imageY = zoomFraction(localY + frameBounds.top - canvasBounds.top, canvasBounds.height, zoomAnchor.current?.imageY);
    zoomAnchor.current = { imageX, imageY, localX, localY };
    setZoom(next);
  }, [fitSize.height, fitSize.width]);

  useEffect(() => {
    const frame = frameRef.current;
    if (!frame) return;
    const original = originalFrame.current;
    function wheelZoom(event: WheelEvent) {
      if ((!event.ctrlKey && !event.metaKey) || !event.deltaY || !event.cancelable || !canvasRef.current) return;
      event.preventDefault();
      if (gestureRef.current || panRef.current) return;
      const dx = original && event.currentTarget === original
        ? frameRef.current!.getBoundingClientRect().left - original.getBoundingClientRect().left : 0;
      zoomAround(zoomRef.current * (event.deltaY < 0 ? 1.1 : 0.9), event.clientX + dx, event.clientY);
    }
    frame.addEventListener("wheel", wheelZoom, { passive: false });
    original?.addEventListener("wheel", wheelZoom, { passive: false });
    return () => {
      frame.removeEventListener("wheel", wheelZoom);
      original?.removeEventListener("wheel", wheelZoom);
    };
  }, [zoomAround, split]);

  function fitImage() {
    setTile(null);
    zoomAnchor.current = null;
    if (zoomFrame.current !== null) cancelAnimationFrame(zoomFrame.current);
    zoomFrame.current = null;
    zoomRef.current = 1;
    setZoom(1);
    if (frameRef.current) {
      frameRef.current.scrollLeft = 0;
      frameRef.current.scrollTop = 0;
    }
  }

  const [tile,setTile]=useState<number|null>(null);
  const tileScale=fitSize.width?Math.min(MAX_ZOOM,Math.max(1,dimensions.width/fitSize.width)):1;
  // A single viewport needs no overlap. For larger images, adjacent views share at least 10%.
  function tileCount(size:number,viewport:number){
    return 1+Math.ceil(Math.max(0,size*tileScale-viewport)/Math.max(1,viewport*.9));
  }
  const tileCols=tileCount(fitSize.width,frameRef.current?.clientWidth||fitSize.width);
  const tileRows=tileCount(fitSize.height,frameRef.current?.clientHeight||fitSize.height);
  useEffect(()=>{
    if(tile!==null&&(zoom!==tileScale||tile>=tileCols*tileRows))setTile(null);
  },[tile,zoom,tileScale,tileCols,tileRows]);
  function scanTile(n:number){
    if(!frameRef.current||gestureRef.current)return;
    const index=Math.max(0,Math.min(tileRows*tileCols-1,n));
    zoomAnchor.current=null;
    if(zoomFrame.current!==null)cancelAnimationFrame(zoomFrame.current);
    zoomRef.current=tileScale;setZoom(tileScale);setTile(index);
    zoomFrame.current=requestAnimationFrame(()=>{
      const el=frameRef.current;
      if(el){
        const y=Math.floor(index/tileCols),x=y%2?tileCols-1-index%tileCols:index%tileCols;
        el.scrollLeft=(el.scrollWidth-el.clientWidth)*x/Math.max(1,tileCols-1);
        el.scrollTop=(el.scrollHeight-el.clientHeight)*y/Math.max(1,tileRows-1);
      }
      zoomFrame.current=null;
    });
  }
  function zoomToSelected() {
    const frame = frameRef.current;
    const box = boxes[selected];
    if (!showAnnotations || !frame || !box || !dimensions.width || !fitSize.width) return;
    zoomAnchor.current = null;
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

  const gestureListener = useRef(onGestureChange);
  useLayoutEffect(() => { gestureListener.current = onGestureChange; }, [onGestureChange]);
  useLayoutEffect(() => {
    if (!draftingPolygon && !paste && !samTarget && !attributeTarget) return;
    gestureListener.current?.(true);
    return () => gestureListener.current?.(false);
  }, [draftingPolygon, !!paste, !!samTarget, !!attributeTarget]);
  useLayoutEffect(() => () => {
    if (gestureRef.current) gestureListener.current?.(false);
    gestureRef.current = null;
  }, []);

  function setGesture(gesture: Gesture | null) {
    if (!gesture && gestureRef.current?.kind === "mask") maskPreview.current?.removeAttribute("d");
    if (!gesture && gestureRef.current?.kind === "roi") setRoiDraft(null);
    if (!gesture && (gestureRef.current?.kind === "polygon" || gestureRef.current?.kind === "obb")) setPolygonPreviewLayer(null);
    if (!gesture && gestureRef.current?.kind === "group") setGroupPreview(null);
    gestureRef.current = gesture;
    gestureListener.current?.(gesture !== null);
  }

  function moveGroup(dx: number, dy: number, preview: boolean) {
    const result = translateBatch(doc, batch.ids, dx, dy, editPolicy);
    if (result.reason) {
      setGroupPreview(null);
      setEditError(result.reason);
      return;
    }
    setEditError("");
    if (!preview) {
      if (result.document !== doc) commit(result.document);
      return;
    }
    if (result.document === doc) return setGroupPreview(null);
    // Project only the translated members. The source geometry remains the hit-test
    // and movement origin for the whole gesture, even after reaching a boundary.
    const nextLayers = layers.slice();
    const nextObjects = storedObjects.map((object, slot) => {
      const shape = result.document.annotation.shapes[slot];
      if (shape === object.shape) return object;
      const box = object.kind === "rectangle" ? rectangleToBox(shape) : null;
      if (box) nextLayers[object.boxIndex] = { ...box, id: object.id, source: shape };
      return { ...object, shape, anchor: box ?? outlineAnchor(shape.points) };
    });
    setGroupPreview({ layers: nextLayers, objects: nextObjects });
  }

  function sampleStroke(gesture: MaskGesture, point: MaskPoint) {
    const { x, y } = maskSample(point);
    const previous = gesture.samples.at(-1);
    if (previous?.x === x && previous.y === y) return;
    gesture.samples.push({ x, y });
    const preview = maskPreview.current;
    if (preview) preview.setAttribute("d", previous ? preview.getAttribute("d") + ` L${x} ${y}` : `M${x} ${y} l0 0`);
  }

  async function finishMask(gesture: MaskGesture) {
    if (gesture.encoding) return;
    gesture.encoding = true;
    const { raster, target, label, samples, mode, diameter } = gesture;
    try {
      const result = strokeMask(raster, dimensions.width, dimensions.height, samples, diameter, mode);
      if (result === raster) return setGesture(null);
      if (!result) {
        setGesture(null);
        if (target && window.confirm("遮罩已全部擦除。要刪除這個物件嗎？取消可保留原遮罩。") &&
            applyHistory(commitMaskStroke(history, removeShape(doc, target.id)))) {
          invalidateSelection();
          setTool("select");
        }
        return;
      }
      const mask = await encodeMask(result);
      if (gestureRef.current !== gesture) return;
      const rendered = tintMask(result, labelColor(label).stroke);
      const fields = { mask, points: maskPoints(result) };
      const next = target ? replaceShape(doc, target.id, fields)
        : insertShape(doc, { ...fields, label, flags: {}, shape_type: "mask" });
      const id = target?.id ?? next.shapeIds[next.shapeIds.length - 1];
      const shape = next.annotation.shapes[next.shapeIds.indexOf(id)];
      decodedMasks.current.add(shape);
      setGesture(null);
      if (!applyHistory(commitMaskStroke(history, next), label)) return;
      setMaskLayers(current => new Map(current).set(shape, rendered));
      setSelectedId(id);
      if (!target) setTool("brush");
    } catch {
      if (gestureRef.current === gesture) setEditError("遮罩未能編碼，尚未變更原物件。按 Esc 取消這一筆再重試。");
    }
  }

  function transformedBox(gesture: Extract<Gesture, { kind: "obb" }>, event: PointerEvent<HTMLCanvasElement>) {
    const { shape } = gesture.object;
    const { x, y } = coords(event, false);
    const corners = boxCorners(shape);
    if (gesture.corner !== null) {
      const [u,v] = corners[gesture.corner];
      return resizeObb(shape, gesture.corner, [u+(x-gesture.startX), v+(y-gesture.startY)], dimensions);
    }
    const cx = (corners[0][0]+corners[2][0])/2, cy = (corners[0][1]+corners[2][1])/2;
    if (Math.hypot(x-cx, y-cy) < displayPixel) return shape;
    const angle = Math.atan2(y-cy, x-cx) - Math.atan2(gesture.startY-cy, gesture.startX-cx);
    const step = Math.PI / 12;
    return rotateBox(shape, event.shiftKey ? Math.round(angle/step)*step : angle, dimensions);
  }

  function pointerDown(event: PointerEvent<HTMLCanvasElement>) {
    if (paste) return;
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
    const point = coords(event);
    const { x, y } = point;
    if (maskTool) {
      if (!studio || multiple || objectLocked || !point.scaleX || !point.scaleY || event.isPrimary === false) return;
      const creating = tool === "mask-new";
      if (!creating && (!selectedMask || !selection)) return setEditError("請先選取一個遮罩。");
      const label = creating ? activeLabel : selection!.shape.label;
      const reason = labelEditBlock(label, editPolicy);
      if (reason) return setEditError(reason);
      event.currentTarget.setPointerCapture(event.pointerId);
      const gesture: MaskGesture = { kind: "mask", startX: x, startY: y, pointerId: event.pointerId,
        previousSelection: batch, target: creating ? null : selection!, raster: creating ? null : selectedMask!,
        label, mode: tool === "erase" ? "erase" : "paint", diameter: maskDiameter, samples: [], encoding: false };
      setEditError("");
      setGesture(gesture);
      sampleStroke(gesture, point);
      return;
    }
    if (tool === "roi") {
      event.currentTarget.setPointerCapture(event.pointerId);
      setGesture({ kind: "roi", pointerId: event.pointerId, startX: x, startY: y, previousSelection: batch });
      return;
    }
    if (primitive(tool)) {
      if (!studio || !showAnnotations || event.isPrimary===false || !point.scaleX || !point.scaleY || !canTarget(activeLabel)) return;
      clearGuide();
      setEditError("");
      if(tool!=="point" && !draftingPolygon) {
        setPolygonPoints([[x,y]]);
        return;
      }
      const shape={label:activeLabel,shape_type:tool,points:[...polygonPoints,[x,y]],flags:{}};
      const check=validateGeometry(shape,dimensions);
      if(!check.valid) return setEditError(check.reason);
      revealClass(activeLabel);
      if(addShape(shape)) clearPolygonDraft();
      return;
    }
    if (tool === "polygon") {
      if (!studio || !showAnnotations || event.isPrimary === false || !point.scaleX || !point.scaleY) return;
      if (!canTarget(activeLabel)) return;
      clearGuide();
      if (nearPolygonStart(point)) finishPolygon();
      else {
        setEditError("");
        setPolygonPoints((points) => [...points, [x, y]]);
      }
      return;
    }
    event.currentTarget.setPointerCapture(event.pointerId);
    const forcedDraw = tool === "draw" && event.shiftKey;
    const additive = studio && tool === "select" && event.shiftKey;
    const selectedBox = forcedDraw || additive ? undefined : boxes[selected];
    if (selection && rotation && !forcedDraw && !additive) {
      const near = ([u,v]: number[]) => Math.hypot((x-u)*point.scaleX, (y-v)*point.scaleY) <= 7;
      const corner = selection.kind === "obb" ? rotation.corners.findIndex(near) : -1;
      if (corner >= 0 || near(rotation.knob)) {
        lastOverlapClick.current = null;
        setGesture({ kind: "obb", object: selection, corner: corner < 0 ? null : corner,
          startX: x, startY: y, pointerId: event.pointerId, previousSelection: batch });
        return;
      }
    }
    const selectedHandle = selectedBox ? resizeHandleAt(selectedBox, x, y) : null;
    if (selectedBox && selectedHandle) {
      lastOverlapClick.current = null;
      setGesture({
        kind: "resize", pointerId: event.pointerId, index: selected, handle: selectedHandle,
        startX: x, startY: y, original: selectedBox, symmetric: event.altKey,
        previousSelection: batch,
      });
      return;
    }
    const priority = { vertex: 0, edge: 1, interior: 2 };
    const hits = forcedDraw ? [] : selectable.flatMap((object, slot) => {
      const { anchor } = object;
      if (!anchor) return [];
      const mask = maskLayers.get(object.shape);
      if (mask && !hitMask(mask, mask.pixels, x, y)) return [];
      const hit = mask ? { part: "interior" as const, distance: 0 } : primitive(object.kind) ? hitTest(object.shape.points,point,object.kind)
        : object.kind === "polygon" || object.kind === "obb" ? hitTest(object.shape.points, point)
        : x >= anchor.x && x <= anchor.x + anchor.width && y >= anchor.y && y <= anchor.y + anchor.height
          ? { part: "interior" as const, distance: 0 } : null;
      return hit ? [{ object, slot, hit, priority: priority[hit.part], distance: hit.distance, area: anchor.width * anchor.height }] : [];
    });
    const last = lastOverlapClick.current;
    let match = hits.at(-1);
    let cycleOnClick: { id: string; vertex: number | null } | undefined;
    if (studio && hits.length > 0) {
      hits.sort((a, b) => a.priority - b.priority || a.distance - b.distance || a.area - b.area || b.slot - a.slot);
      const repeated = !additive && last && Math.hypot(last.x - event.clientX, last.y - event.clientY) <= 3;
      const prior = hits.findIndex(({ object }) => object.id === (repeated ? last.id : selectedId));
      match = hits[repeated || event.altKey ? (prior + 1) % hits.length : 0];
      // A second press on the same polygon may start a drag. Cycle only if it ends as a click.
      if (repeated && !event.altKey && selection?.kind === "polygon" &&
          hits[prior]?.object === selection && match.object !== selection) {
        cycleOnClick = { id: match.object.id, vertex: match.hit.part === "vertex" ? match.hit.index : null };
        match = hits[prior];
      }
    }
    const target = match?.object;
    if (additive && target) return toggleObject(target.id);
    lastOverlapClick.current = target ? { x: event.clientX, y: event.clientY, id: cycleOnClick?.id ?? target.id } : null;
    if (target) {
      const vertex = match?.hit.part === "vertex" && (target.kind === "polygon" || target.kind==="line" ||
        (target.kind==="circle" && match.hit.index===1)) ? match.hit.index : null;
      // Defer ordinary single selection until release so a drag keeps the group.
      if (multiple && batch.ids.has(target.id)) {
        setGesture({ kind: "group", pointerId: event.pointerId, startX: x, startY: y, source: doc,
          previousSelection: batch, clickId: target.id, vertex, moved: false });
        return;
      }
      setSelectedId(target.id, vertex);
      if (maskLayers.has(target.shape)) return;
      if (target.kind === "polygon" || target.kind === "obb" || primitive(target.kind)) {
        setGesture({
          kind: "polygon", pointerId: event.pointerId, startX: x, startY: y, object: target,
          vertices: primitive(target.kind) ? target.shape.points : polygonVertices(target.shape.points), vertex, moved: false, cycleOnClick,
          previousSelection: batch, previousVertex: selectedVertex,
        });
        return;
      }
      const index = target.boxIndex;
      setGesture({ kind: "move", pointerId: event.pointerId, index, startX: x, startY: y, original: boxes[index], previousSelection: batch });
    } else if (tool === "draw") {
      if (!canTarget(activeLabel)) return;
      revealClass(activeLabel);
      const draft = { x, y, width: 0, height: 0, label: activeLabel };
      setSelectedId(null);
      setGesture({ kind: "draw", pointerId: event.pointerId, index: boxes.length, startX: x, startY: y, latest: draft, previousSelection: batch });
      setDraftBoxes([...boxes, draft]);
    } else {
      clearSelection();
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
    if (!gesture && !maskTool && !crosshair && !coordinateRef.current && !draftingPolygon) return;
    const point = coords(event, gesture?.kind !== "polygon" && !maskTool);
    if (maskTool && maskCursor.current && !editingDisabled) {
      const sample = maskSample(point);
      maskCursor.current.setAttribute("cx", String(sample.x));
      maskCursor.current.setAttribute("cy", String(sample.y));
      maskCursor.current.setAttribute("visibility", "visible");
    }
    if (coordinateRef.current) coordinateRef.current.textContent = `${Math.floor(Math.min(dimensions.width - 1, point.x))}, ${Math.floor(Math.min(dimensions.height - 1, point.y))}`;
    if (editingDisabled) return;
    guideRef.current?.setAttribute("transform", `translate(${point.x} ${point.y})`);
    if (draftingPolygon && polygonPreview.current && !panMode && !spaceDownRef.current) {
      // Updating just the guide keeps pointer movement independent of the number of stored shapes.
      const last = polygonPoints[polygonPoints.length - 1];
      const snap = polygonPoints.length >= 3 && nearPolygonStart(point);
      const [x, y] = snap ? polygonPoints[0] : [point.x, point.y];
      polygonPreview.current.toggleAttribute("data-snapped", snap);
      const [a,b]=last;
      const radius=Math.hypot(x-a,y-b);
      polygonPreview.current.setAttribute("d",tool==="circle"
        ? `M${a-radius} ${b}a${radius} ${radius} 0 1 0 ${2*radius} 0a${radius} ${radius} 0 1 0 ${-2*radius} 0`
        : `M${a} ${b} L${x} ${y}`);
    }
    if (!gesture) return;
    const { x, y } = point;
    const dx = x - gesture.startX;
    const dy = y - gesture.startY;
    if (gesture.kind === "mask") {
      if (!gesture.encoding) sampleStroke(gesture, point);
      return;
    }
    if (gesture.kind === "roi") return setRoiDraft(regionBounds(gesture, x, y));
    if (gesture.kind === "group") {
      if (!point.scaleX || !point.scaleY) return cancelPointer(event.pointerId);
      gesture.moved ||= dx !== 0 || dy !== 0;
      return moveGroup(dx, dy, true);
    }
    if (gesture.kind === "obb") {
      const shape = transformedBox(gesture, event);
      setPolygonPreviewLayer(shape === gesture.object.shape ? null : {
        ...gesture.object, kind: "obb", boxIndex: -1, shape, anchor: outlineAnchor(shape.points),
      });
      return;
    }
    if (gesture.kind === "polygon") {
      if (!point.scaleX || !point.scaleY) return cancelPointer(event.pointerId);
      const points = offsetVertices(gesture.vertices, dx, dy, gesture.vertex);
      gesture.moved ||= points !== gesture.vertices;
      setPolygonPreviewLayer(points === gesture.vertices ? null : {
        ...gesture.object, shape: { ...gesture.object.shape, points }, anchor: outlineAnchor(points,gesture.object.kind),
      });
      return;
    }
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
    setDraftBoxes(next);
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
    if (gesture.kind === "mask") {
      if (!gesture.encoding) {
        sampleStroke(gesture, coords(event, false));
        void finishMask(gesture);
      }
      return;
    }
    if (gesture.kind === "roi") {
      const point = coords(event);
      const bounds = regionBounds(gesture, point.x, point.y);
      setGesture(null);
      if (bounds[2] - bounds[0] < 2 || bounds[3] - bounds[1] < 2) return setEditError("請拖曳選取預框區域。");
      setEditError("");
      setTool("select");
      onRegion?.(bounds);
      return;
    }
    if (gesture.kind === "group") {
      const point = coords(event);
      if (!point.scaleX || !point.scaleY || doc !== gesture.source || batch !== gesture.previousSelection) {
        return cancelPointer(event.pointerId);
      }
      setGesture(null);
      if (!gesture.moved) return setSelectedId(gesture.clickId, gesture.vertex);
      lastOverlapClick.current = null;
      return moveGroup(point.x - gesture.startX, point.y - gesture.startY, false);
    }
    if (gesture.kind === "obb") {
      const shape = transformedBox(gesture, event);
      setGesture(null);
      if (shape !== gesture.object.shape) commit(replaceShape(doc, gesture.object.id, shape));
      else {
        const { x, y } = coords(event, false);
        if (x !== gesture.startX || y !== gesture.startY) setEditError("旋轉框無法套用，請確認四角在影像內且長寬大於零。");
      }
      return;
    }
    if (gesture.kind === "polygon") {
      if (!gesture.moved) {
        setGesture(null);
        const next = gesture.cycleOnClick;
        if (next) setSelectedId(next.id, next.vertex);
        return;
      }
      lastOverlapClick.current = null;
      // Capture can deliver the release outside the image or past the last move.
      // Use the actual endpoint so an invalid release never saves a clamped vertex.
      const point = coords(event, false);
      if (!point.scaleX || !point.scaleY) return cancelPointer(event.pointerId);
      const points = offsetVertices(gesture.vertices, point.x - gesture.startX, point.y - gesture.startY, gesture.vertex);
      if (points === gesture.vertices) return setGesture(null);
      updatePolygon(gesture.object, points, gesture.vertex);
      return;
    }
    setGesture(null);
    setDraftBoxes(null);
    const latest = gesture.latest;
    if (gesture.kind === "draw") {
      if (!latest || tinyBox(latest)) setObjectSelection(gesture.previousSelection);
      else addShape(boxToRectangle(latest));
    } else if (latest && gesture.original && !sameBounds(latest, gesture.original)) {
      updateGeometry(gesture.index, latest);
    }
  }

  function cancelPointer(pointerId?: number) {
    const active = gestureRef.current?.pointerId ?? panRef.current?.pointerId;
    if (active === undefined || pointerId !== undefined && pointerId !== active) return;
    if (gestureRef.current) {
      setDraftBoxes(null);
      const gesture = gestureRef.current;
      setObjectSelection(gesture.previousSelection, gesture.kind === "polygon" ? gesture.previousVertex : null);
      lastOverlapClick.current = null;
      setGesture(null);
    }
    panRef.current = null;
    const canvas = canvasRef.current;
    if (canvas?.hasPointerCapture?.(active)) canvas.releasePointerCapture(active);
    clearGuide();
  }

  function cancelCanvasGesture() {
    if (paste) return endPaste();
    if (gestureRef.current || panRef.current) return cancelPointer();
    if (panMode || spaceDownRef.current) {
      releaseSpacePan();
      setPanMode(false);
      return;
    }
    if (draftingPolygon) clearPolygonDraft();
  }

  function undo() {
    if (editingDisabled || gestureRef.current || !history.past.length) return;
    if (applyHistory(undoDocument(history))) invalidateSelection();
  }

  function redo() {
    if (editingDisabled || gestureRef.current || !history.future.length) return;
    if (applyHistory(redoDocument(history))) invalidateSelection();
  }

  function acceptAutomatic(){
    if(!automatic||!suggestionShapes?.length||objectLocked||gestureRef.current||suggestionDemo)return;
    const known=new Set(doc.annotation.shapes.map(s=>JSON.stringify([s.shape_type,s.points,s.label])));
    const candidates=suggestionShapes.filter(s=>{
      const key=JSON.stringify([s.shape_type,s.points,s.label]);
      if(known.has(key))return false;
      known.add(key);
      return true;
    });
    if(!candidates.length){setEditError("建議與現有物件重複。");return;}
    if(candidates.some(s=>labelEditBlock(s.label,editPolicy)||(labels.length&&!labels.includes(s.label)))){
      setEditError("候選類別未對應或已鎖定，請到 AI 預標註檢查。");return;
    }
    if(commit(appendShapes(doc,candidates)))reject(incomingSuggestions);
  }
  function onKeyDown(event: KeyboardEvent<HTMLCanvasElement>) {
    if(fast && !event.nativeEvent.isComposing && !event.altKey && !event.metaKey && !event.ctrlKey &&
       !event.shiftKey && !readOnly && !gestureRef.current && !panRef.current && !draftingPolygon &&
       !paste && !samTarget && !attributeTarget && !suggestionReview && !panMode){
      const key=event.key.toLowerCase();
      const actions:Record<string,()=>void>={
        q:()=>chooseView(!originalOnly),
        arrowup:()=>onQuickNext?.(false),arrowdown:()=>onQuickNext?.(true),
        g:()=>onQuickWork?.("confirm_negative"),f:()=>onQuickWork?.("flag"),
        s:()=>{if(sam&&!objectLocked&&!selectionLost&&!labelEditBlock(selection?.shape.label??activeLabel,editPolicy))beginSam();},
      };
      if(automatic&&suggestionShapes?.length&&!originalOnly){
        actions[" "]=acceptAutomatic;actions.r=()=>reject(incomingSuggestions);
      }
      if(key==="tab"&&canCycle){event.preventDefault();cycleSelection(1);return;}
      if(Object.hasOwn(actions,key)){
        event.preventDefault();event.stopPropagation();
        if(!event.repeat)actions[key]();
        return;
      }
    }
    dispatchWorkbenchCommand(event.nativeEvent, {
      shortcuts, gesture: Boolean(gestureRef.current || panRef.current || paste) || (draftingPolygon && "polygon"),
      panMode: panMode || spaceDownRef.current,
      selected: selected >= 0 || batch.ids.size > 0 || (selectionLost && event.key === "Escape"),
      editingDisabled,
      originalOnly,
    }, (command) => {
      switch (command) {
        case "compareOriginal": setCompare(true); return;
        case "copyVectors":
          if (!clipboard || clipboard.blocked || !batch.ids.size) return false;
          return clipboard.onCopy();
        case "pasteVectors": return startPaste();
        case "finishPolygon": return finishPolygon();
        case "cancelGesture": case "exitPan": return cancelCanvasGesture();
        case "deselect":
          if (selectedVertex !== null) {
            lastOverlapClick.current = null;
            return setSelectedId(selectedId);
          }
          return clearSelection();
        case "zoomIn": case "zoomOut":
          return zoomAround(zoomRef.current * (command === "zoomOut" ? 0.9 : 1.1));
        case "holdPan":
          spaceDownRef.current = true;
          setSpacePan(true);
          return;
        case "togglePan": return togglePan();
        case "fitImage": return fitImage();
        case "zoomSelection": return zoomToSelected();
        case "pan": {
          const frame = frameRef.current;
          if (frame && zoomRef.current > 1) {
            const [dx, dy] = ARROW_STEPS[event.key];
            const step = event.shiftKey ? 100 : 32;
            frame.scrollLeft += dx * step;
            frame.scrollTop += dy * step;
          }
          return;
        }
        case "nextObject": case "previousObject":
          if (!studio || !showAnnotations) return false;
          return cycleSelection(command === "nextObject" ? 1 : -1);
        case "raiseLayer": case "lowerLayer":
          if (!studio) return false;
          return moveLayer(command === "raiseLayer");
        case "assignLabel": {
          const label = orderedLabels[workbenchDigit(event.nativeEvent) - 1];
          if (!label) return false;
          return assignLabel(label);
        }
        case "findClass": return classSearchRef.current?.focus({ preventScroll: true });
        case "toggleLabels": return setShowLabels((current) => !current);
        case "toggleCrosshair": return toggleCrosshair();
        case "draw": case "select": return chooseTool(command);
        case "undo": return undo();
        case "redo": return redo();
        case "deleteSelection": return deleteSelection();
        case "moveSelection": case "resizeSelection": {
          const [x, y] = ARROW_STEPS[event.key];
          const step = event.shiftKey ? 10 : 1;
          if (multiple) {
            if (command === "moveSelection") moveGroup(x * step, y * step, false);
            return;
          }
          if (selection && primitive(selection.kind)) {
            if (command==="moveSelection")
              updatePolygon(selection,offsetVertices(selection.shape.points,x*step,y*step,selectedVertex),selectedVertex);
            return;
          }
          if (selection?.kind === "obb") {
            const shape = selection.shape;
            const [a,b,c] = shape.points;
            const angle = Math.atan2(b[1]-a[1], b[0]-a[0]);
            const next = command === "moveSelection" ? translate(shape,x*step,y*step,dimensions)
              : resizeObb(shape,2,[c[0]+step*(x*Math.cos(angle)-y*Math.sin(angle)),
                c[1]+step*(x*Math.sin(angle)+y*Math.cos(angle))],dimensions);
            if (next !== shape) commit(replaceShape(doc, selection.id, next));
            return;
          }
          const box = boxes[selected];
          if (!box) return;
          const changed = command === "resizeSelection"
            ? { ...box, width: Math.max(MIN_SIZE, box.width + x * step), height: Math.max(MIN_SIZE, box.height + y * step) }
            : { ...box, x: box.x + x * step, y: box.y + y * step };
          const resized = clampBox(changed, dimensions.width, dimensions.height);
          if (!sameBounds(box, resized)) updateGeometry(selected, resized);
          return;
        }
        default: return false; // Let the workbench own navigation, save and classification.
      }
    });
  }

  function releaseSpacePan() {
    spaceDownRef.current = false;
    setSpacePan(false);
  }

  function changeLabel({ id, shape, kind }: ObjectLayer, label: string) {
    if (objectLocked || gestureRef.current || panRef.current || !showAnnotations ||
        kind === "protected" || !isVisibleLabel(shape.label) || shape.label === label || (multiple && batch.ids.has(id))) return;
    // Edited LabelMe polygons must omit the optional duplicate closing point.
    const patch = kind === "polygon" ? { label, points: polygonVertices(shape.points) } : { label };
    commit(replaceShape(doc, id, patch), id === selectedId ? label : undefined);
  }

  function assignLabel(label: string) {
    if (multiple) return applyBatch({ type: "relabel", label });
    if (editingDisabled || gestureRef.current || !canTarget(label)) return;
    chooseActiveLabel(label);
    if (selection) changeLabel(selection, label);
  }

  function chooseActiveLabel(label: string) {
    setEditError("");
    setActiveLabel(label);
    const next = [label, ...recents.filter(l => l !== label)].slice(0, 3);
    setRecents(next);
    storePreference(":recent", next);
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
    dispatchWorkbenchCommand(event.nativeEvent, { shortcuts }, (command) => {
      if (command === "cancelClassSearch") return finishClassSearch();
      if (command === "acceptClassResult") {
        if (activeClassResult >= 0) finishClassSearch(matchingLabels[activeClassResult]);
        return;
      }
      if (activeClassResult < 0 || (command !== "nextClassResult" && command !== "previousClassResult")) return false;
      const step = command === "nextClassResult" ? 1 : -1;
      setClassResultIndex((activeClassResult + step + matchingLabels.length) % matchingLabels.length);
    });
  }

  function toggleCrosshair() {
    setCrosshair((current) => !current);
  }

  function sweepTinyBoxes() {
    if (objectLocked || gestureRef.current) return;
    const tinyIds = new Set(layers.filter(tinyBox).map(({ id }) => id));
    if (!tinyIds.size) return;
    if (!commit(removeShapes(doc, tinyIds))) return;
    if (selectedId && tinyIds.has(selectedId)) invalidateSelection();
    canvasRef.current?.focus({ preventScroll: true });
  }

  function addCenteredBox() {
    if (editingDisabled || gestureRef.current || dimensions.width < MIN_SIZE || dimensions.height < MIN_SIZE) return;
    const width = Math.max(MIN_SIZE, Math.round(dimensions.width / 4));
    const height = Math.max(MIN_SIZE, Math.round(dimensions.height / 4));
    const box = { x: Math.floor((dimensions.width - width) / 2), y: Math.floor((dimensions.height - height) / 2), width, height, label: activeLabel };
    addShape(boxToRectangle(box));
    canvasRef.current?.focus();
  }

  function chooseTool(mode: DrawingTool) {
    if (gestureRef.current) return;
    if (primitive(mode) || mode === "polygon" || mode === "mask-new") clearSelection();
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
    disabled={objectLocked || !imageUrl} onClick={addCenteredBox}><span className="center-action-icon" aria-hidden="true">⊞</span><span>新增置中框</span></button>;
  const cleanupAction = <button className="quiet-button" type="button" disabled={objectLocked || !boxes.some(tinyBox)} onClick={sweepTinyBoxes}
    title="移除任一邊短於 3 像素的框，可復原">清理小框</button>;
  const viewUtilities = <>
    <button className="quiet-button" type="button" {...shortcuts.button("zoomSelection", "放大目前選取框")} onClick={zoomToSelected} disabled={!showAnnotations || selected < 0}>選取框</button>
    {!studio && <button className={`quiet-button ${panMode ? "active" : ""}`} type="button" {...shortcuts.button("togglePan", "開啟或關閉平移模式")} aria-pressed={panMode} onClick={togglePan}>平移</button>}
  </>;
  const overlayControls = <div className="canvas-overlay-controls" role="group" aria-label="畫布輔助顯示">
    <button className="quiet-button" type="button" aria-pressed={showLabels} {...shortcuts.button("toggleLabels", "顯示標籤")}
      onClick={() => setShowLabels((current) => !current)} disabled={editingDisabled}>顯示標籤</button>
    <button className="quiet-button" type="button" aria-pressed={crosshair} {...shortcuts.button("toggleCrosshair", "十字輔助線")}
      onClick={toggleCrosshair} disabled={editingDisabled}>十字輔助線</button>
  </div>;
  const selectedBox = polygonPreviewLayer ? undefined : boxes[selected];
  const rotation = (() => {
    if (!studio || !showAnnotations || objectLocked || !selection || maskTool || tool === "roi" || tool === "polygon" ||
        (selection.kind !== "rectangle" && selection.kind !== "obb")) return null;
    const corners = boxCorners(polygonPreviewLayer?.shape ?? (selectedBox ? boxToRectangle(selectedBox) : selection.shape));
    const [a,b] = corners;
    const angle = Math.atan2(b[1]-a[1], b[0]-a[0]);
    const mid = [(a[0]+b[0])/2, (a[1]+b[1])/2];
    const offset = (d: number) => [mid[0]+Math.sin(angle)*d*displayPixel, mid[1]-Math.cos(angle)*d*displayPixel];
    // Keep the rotation handle clear of the drag target on small boxes near the image edge.
    const center = [(a[0]+corners[2][0])/2, (a[1]+corners[2][1])/2];
    const knob = [24, 18, 12, 8, -12, -24, -36].map(offset).find(([x,y]) =>
      x >= 6*displayPixel && x <= dimensions.width-6*displayPixel &&
      y >= 6*displayPixel && y <= dimensions.height-6*displayPixel &&
      [center, ...corners].every(([u,v]) => Math.hypot(x-u, y-v) >= 12*displayPixel));
    if (!knob) return null;
    return { corners, mid, knob, angle };
  })();
  const activeColor = labelColor(activeLabel);
  const handleSize = studio ? 8 * displayPixel : Math.max(8, dimensions.width / 130);
  const guidePath = `M${-dimensions.width} 0 H${dimensions.width} M0 ${-dimensions.height} V${dimensions.height}`;
  const canCycle = showAnnotations && !draftingPolygon && selectable.length > 0;
  const objectList = <div className="annotation-object-list" inert={!!paste || !!samTarget}>
    {studio && (objects.length > 0 || objectListTarget) && <div className="box-list-heading">
      {batch.ids.size === 0 && <strong>物件標注</strong>}
      <span aria-label="已選物件數量" aria-live="polite">已選 {batch.ids.size} / {objects.length}</span>
      {selection && <button type="button" className="text-action" disabled={objectLocked} aria-label="編輯物件屬性"
        onClick={() => { if (!gestureRef.current && !panRef.current) setAttributeTarget(selection); }}>屬性</button>}
      {batch.ids.size > 0 && <button type="button" className="text-action" onClick={clearSelection}>清除選取</button>}
    </div>}
    {studio && labelCounts.size > 0 && <details className="canvas-class-visibility">
      <summary>類別顯示
        <span>{activeSoloLabel ?? `${labelCounts.size - [...labelCounts.keys()].filter((label) => hiddenLabels.has(label)).length} / ${labelCounts.size}`}</span>
        {lockedLabels.size > 0 && <strong aria-label={`已鎖定 ${lockedLabels.size} 個類別`}><ClassLockIcon locked />{lockedLabels.size}</strong>}
      </summary>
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
              setEditError("");
              lastOverlapClick.current = null;
            }}>只顯示</button>
          {onLockedLabelsChange && <button type="button" className="quiet-button class-lock"
            aria-label={`${lockedLabels.has(label) ? "解鎖" : "鎖定"}「${label}」`} aria-pressed={lockedLabels.has(label)}
            title={`${lockedLabels.has(label) ? "解鎖" : "鎖定"}「${label}」`}
            disabled={objectLocked || !showAnnotations} onClick={() => toggleClassLock(label)}>
            <ClassLockIcon locked={lockedLabels.has(label)} />
          </button>}
        </li>)}
      </ul>
    </details>}
    {studio && multiple && <div className="batch-actions" role="group" aria-label="批次編輯已選物件">
      <select aria-label="批次變更類別" value="" disabled={objectLocked}
        onChange={event => applyBatch({ type: "relabel", label: event.target.value })}>
        <option value="" disabled>批次改類</option>
        {availableLabels.map(label => {
          const reason = labelEditBlock(label, editPolicy);
          return <option key={label} value={label} disabled={!!reason}>
            {label}{reason && (lockedLabels.has(label) ? " · 已鎖定" : " · 已隱藏")}
          </option>;
        })}
      </select>
      <button type="button" className="quiet-button" aria-label={`刪除已選 ${batch.ids.size} 個物件`}
        disabled={objectLocked} onClick={deleteSelection}>刪除 {batch.ids.size} 個</button>
    </div>}
    <div className="box-list" role="list" aria-label="標注物件清單">
      {objects.map((object, slot) => {
        const { id, shape, boxIndex: index } = object;
        const hidden = studio && !isVisibleLabel(shape.label);
        const locked = lockedLabels.has(shape.label);
        const unavailable = !showAnnotations || Boolean(labelEditBlock(shape.label, editPolicy));
        const position = String(slot + 1).padStart(2, "0");
        const box = boxes[index];
        const active = batch.ids.has(id) || (id === "draft" && index === selected);
        const grouped = multiple && active;
        const mask = maskLayers.get(shape);
        const selectableRow = Boolean(box) || (studio && (object.kind === "polygon" || object.kind === "obb" || primitive(object.kind) || !!mask));
        const rowControls = <span className="object-select-controls">
          {studio && selectableRow && !mask && id !== "draft" && <label>
            <input type="checkbox" aria-label={`勾選第 ${slot + 1} 個物件`} checked={active}
              onClick={focusAfterPointerClick}
              disabled={objectLocked || unavailable || !!selectedMask} onChange={() => toggleObject(id)} />
          </label>}
          {selectableRow ? <button className="box-select" type="button"
            aria-label={box ? `選取第 ${index + 1} 個框選` : `選取第 ${slot + 1} 個${mask ? "遮罩" : geometryName(object.kind)}`}
            aria-description={box ? `物件 ${slot + 1}，矩形` : undefined}
            aria-pressed={active} disabled={unavailable || draftingPolygon || id === "draft" || (!!mask && readOnly)}
            onClick={(event) => {
              if (studio && event.shiftKey) {
                focusAfterPointerClick(event);
                return toggleObject(id);
              }
              lastOverlapClick.current = null;
              setSelectedId(id);
              if (!box) canvasRef.current?.focus({ preventScroll: true });
            }}>{position}</button>
            : <span className="box-select">{position}</span>}
        </span>;
        const labelPicker = (name: string) => (
          <select aria-label={name} title={grouped ? "請使用上方批次改類" : shape.label} value={shape.label} disabled={objectLocked || unavailable || grouped}
            onChange={(event) => changeLabel(object, event.target.value)}>
            {[...new Set([shape.label, ...labels])].map((label) => <option key={label}>{label}</option>)}
          </select>
        );
        const hover = {
          onMouseEnter: () => outlines.current.get(id)?.setAttribute("data-hovered", "true"),
          onMouseLeave: () => outlines.current.get(id)?.removeAttribute("data-hovered"),
        };
        const source = shape.annotation_source;
        const model = source && typeof source === "object" && "model_name" in source && typeof source.model_name === "string"
          ? source.model_name : undefined;
        const score = studio && (model || typeof shape.score === "number") && <span className="object-score"
          title={model ? "已套用模型 · " + model : undefined}>{model && "AI "}{typeof shape.score === "number" && Math.round(shape.score*100) + "%"}</span>;
        if (!box) return <div {...hover} className={`box-row shape-info-row ${active ? "selected" : ""}`} role="listitem" data-shape-id={id}
          data-hidden={hidden || undefined} key={id}>
          {rowControls}
          {studio && <span className="class-swatch" aria-hidden="true" style={{ backgroundColor: labelColor(shape.label).stroke }} />}
          <div className="shape-info">
            {studio && (object.kind === "polygon" || object.kind === "obb" || primitive(object.kind))
              ? labelPicker(`第 ${slot + 1} 個${geometryName(object.kind)}類別`)
              : <strong title={shape.label}>{shape.label}</strong>}
            <small>{mask ? `遮罩 · ${mask.width} × ${mask.height}${editingDisabled ? " · 唯讀" : ""}` : failedMasks.has(shape) ? "遮罩 · 無法讀取，請檢查原檔" : objectDescription(object)}{locked ? " · 已鎖定" : object.kind === "polygon" && (editingDisabled || !studio) ? " · 唯讀" : ""}</small>
          </div>{score}
        </div>;
        return <div {...hover} className={`box-row ${active ? "selected" : ""}`} role="listitem"
          data-shape-id={id} data-hidden={hidden || undefined} key={id}>
          {rowControls}
          {studio && <span className="class-swatch" aria-hidden="true" style={{ backgroundColor: labelColor(box.label).stroke }} />}
          {labelPicker(`第 ${index + 1} 個框選類別`)}
          {score}
          <span className="shape-metrics">
            <small>{locked ? "矩形 · 已鎖定" : editingDisabled ? "矩形 · 唯讀" : hidden ? "矩形 · 隱藏" : "矩形"}</small>
            <span className="box-coordinates">{Math.round(box.width)} × {Math.round(box.height)}</span>
          </span>
          <button className="icon-button danger-text" aria-label={`刪除第 ${index + 1} 個框選`} disabled={objectLocked || unavailable || grouped} onClick={() => deleteBox(index)} type="button">×</button>
        </div>;
      })}
    </div>
    {objectListTarget && objects.length === 0 && <p className="annotation-object-empty">{editingDisabled ? "尚無矩形。" : "在畫布上拖曳新增矩形。"}</p>}
    {studio && showAnnotations && selectedBox && <div className="annotation-object-geometry" role="group" aria-label="選取框位置與尺寸">
      <span><small>X</small>{Math.round(selectedBox.x)}</span><span><small>Y</small>{Math.round(selectedBox.y)}</span>
      <span><small>W</small>{Math.round(selectedBox.width)}</span><span><small>H</small>{Math.round(selectedBox.height)}</span>
      <button type="button" className="text-action" onClick={() => canvasRef.current?.focus()}>聚焦畫布</button>
    </div>}
  </div>;
  const panning = panMode || spacePan;
  const classControls = <>
          <label className="label-picker">類別
            {studio && <span className="class-swatch" aria-hidden="true" style={{ backgroundColor: activeColor.stroke }} />}
            <select aria-label="目前類別" aria-keyshortcuts={shortcuts.aria("assignLabel", { count: availableLabels.length })} value={activeLabel} onChange={(event) => {
              if (canTarget(event.target.value)) chooseActiveLabel(event.target.value);
              if (studio) canvasRef.current?.focus({ preventScroll: true });
            }} disabled={editingDisabled}>
              {availableLabels.map((label) => <option key={label} value={label} disabled={lockedLabels.has(label)}>{label}{lockedLabels.has(label) && " · 已鎖定"}</option>)}
            </select>
          </label>
          <div className="canvas-class-search" onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget)) updateClassQuery("");
          }}>
            <input ref={classSearchRef} type="search" role="combobox" aria-label="搜尋框選類別" aria-keyshortcuts={shortcuts.aria("findClass")}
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
  </>;

  return (
    <section className="canvas-panel" aria-label="圖片標注編輯器">
      {attributeTarget && <ShapeAttributes shape={attributeTarget.shape}
        close={() => setAttributeTarget(null)}
        apply={fields => {
          if (selection?.id !== attributeTarget.id || selection.shape !== attributeTarget.shape || editingDisabled) return false;
          const next = replaceShape(doc, selection.id, fields);
          const updated = next.annotation.shapes[next.shapeIds.indexOf(selection.id)];
          if (selectedMask) decodedMasks.current.add(updated);
          if (!commit(next)) return false;
          if (selectedMask) setMaskLayers(current => new Map(current).set(updated, selectedMask));
          return true;
        }} />}
      {paste && <section className="paste-preview" aria-label="貼上預覽"
        onKeyDown={e => dispatchWorkbenchCommand(e.nativeEvent, { shortcuts, gesture: true }, command => {
          if (command === "cancelGesture") return endPaste();
          return false;
        })}>
        <strong>貼上 {paste.snapshot.shapes.length} 個物件</strong>
        <span>{paste.snapshot.width} × {paste.snapshot.height} → {dimensions.width} × {dimensions.height} px</span>
        <span>{[...new Set(paste.snapshot.shapes.map(shape => shape.label))].join("、")}</span>
        {differentSize && <>{(["original", "scale"] as const).map(mode => {
          const reason = (mode === "scale" ? scaledPlan : originalPlan)?.reason;
          return <button key={mode} disabled={!!reason || pasteBlocked} type="button" className="quiet-button"
            aria-pressed={paste.mode === mode} title={reason ?? undefined}
            onClick={() => setPaste({ ...paste, mode })}>{mode === "scale" ? "依寬高比例縮放" : "按原像素"}</button>;
        })}</>}
        <button className="quiet-button" type="button" onClick={endPaste}>取消貼上</button>
        <button className="primary-button" type="button" disabled={pasteBlocked || !preview || !!preview.reason} onClick={confirmPaste}>確認貼上</button>
        {pasteBlocked ? <small role="alert">無法編輯或剪貼內容已變更，請取消並重試。</small> :
          [...new Set([originalPlan?.reason, scaledPlan?.reason])].map(reason => reason &&
            <small key={reason} role="alert">{differentSize && (!originalPlan?.reason || !scaledPlan?.reason)
              ? originalPlan?.reason ? "按原像素不可用。" : "比例縮放不可用。" : ""}{reason}</small>)}
        {!!omittedFields?.length && <small>不帶入 {omittedFields.join("、")}</small>}
      </section>}
      {clipboard && <div className="studio-strip" inert={!!paste || !!samTarget}>
        {studioMode === "review" && <div className="review-step">
          <button type="button" disabled={!canCycle} onClick={() => cycleSelection(-1)} aria-label="複查上個物件">‹</button>
          <button type="button" disabled={!canCycle} onClick={() => cycleSelection(1)} aria-label="複查下個物件">下一物件 ›</button>
        </div>}
        {classControls}
        <div className="label-slots" role="group" aria-label="快速類別">
          {[...new Set([...orderedLabels.slice(0, 9), ...recents.filter(l => availableLabels.includes(l))])].map((label, index) =>
            <button key={label} type="button" title={label} aria-label={"快速套用 " + label} aria-pressed={activeLabel === label}
              disabled={objectLocked || lockedLabels.has(label)} onClick={() => {
                assignLabel(label); canvasRef.current?.focus({ preventScroll: true });
              }}>
              <i style={{ background: labelColor(label).stroke }}/><kbd>{index < 9 ? index + 1 : "↺"}</kbd><span>{label}</span>
            </button>)}
        </div>
        <details className="strip-options"><summary title="設定類別數字鍵">快捷鍵</summary><div>
          <strong>數字鍵對應</strong>
          {orderedLabels.slice(0, 9).map((label, index) => <label key={index}>{index+1}
            <select aria-label={"數字鍵 " + (index+1)} value={label} onChange={e => changeSlot(index, e.target.value)}>
              {availableLabels.map(l => <option key={l}>{l}</option>)}
            </select></label>)}
          {recents.length > 0 && <small>最近使用 · {recents.join("、")}</small>}
        </div></details>
        <button type="button" disabled={originalOnly || !imageUrl} aria-label="切換影像強化" aria-pressed={enhance && !originalOnly}
          title="按住 Shift+C 比較原始影像" onClick={() => {setEnhance(!enhance); canvasRef.current?.focus({ preventScroll: true });}}>強化</button>
        <details className="strip-options"><summary aria-label="影像強化設定">⌄</summary><div>
          <strong>影像強化 · 僅供檢視</strong>
          {recipe ? <small>顯示配方 · {recipe.name || "未命名"}</small> : (["contrast", "saturation"] as const).map(key => <label key={key}>{key === "contrast" ? "對比" : "飽和"}
            <input type="range" aria-label={key === "contrast" ? "強化對比" : "強化飽和度"} min="0" max="4" step="0.1"
              value={settings[key]} disabled={originalOnly} onChange={e => adjustEnhancement({ ...settings, [key]: Number(e.target.value) })} />
            {settings[key].toFixed(1)}</label>)}
          {split && <button type="button" onClick={() => setSideBySide(false)}>結束比較</button>}
                {onOpenEnhancements && <button type="button" className="quiet-button canvas-menu-wide"
                  onClick={event => { event.currentTarget.closest("details")!.open = false; onOpenEnhancements(); }}>影像強化</button>}
          <small>在畫布按住 Shift+C 比較原始影像</small>
          {!recipe && <button type="button" onClick={() => adjustEnhancement(defaultEnhancement)}>還原預設</button>}
        </div></details>
        {onPreviewImage && <button type="button" className="quick-predict" disabled={objectLocked}
          onClick={onPreviewImage} title="用目前模型預覽這張影像，確認前不會寫入標註">AI 預框</button>}
        {onRegion && <button type="button" aria-pressed={tool === "roi"} disabled={objectLocked}
          onClick={() => chooseTool(tool === "roi" ? "select" : "roi")}>區域預框</button>}
        {region && <button type="button" aria-label="清除區域" onClick={() => onRegion?.(null)}>×</button>}

        {clipboard?.snapshot && !paste && <button type="button" className="quiet-button paste-trigger"
        aria-label="貼上物件" {...shortcuts.button("pasteVectors", "貼上物件")} disabled={objectLocked || clipboard.blocked}
        onClick={startPaste}>貼上 {clipboard.snapshot.shapes.length} 個 · {shortcuts.label("pasteVectors")}</button>}
      </div>}
      {fast&&!samTarget&&<div className="quick-guide" style={{order:-3}}>
        <strong>快標</strong><span>↑ ↓ 換圖　Enter 保存前進　G 正常　F 待確認　S 遮罩　Q 原圖　Tab 換物件</span>
        {automatic&&suggestionShapes?.length?<><button disabled={objectLocked} onClick={acceptAutomatic}>Space 採用 {suggestionShapes.length} 個</button>
          <button onClick={()=>reject(incomingSuggestions)}>R 略過</button></>:<button onClick={onFastModel}>設定 AI 預框</button>}
      </div>}
      <div className="canvas-toolbar" aria-label="畫布工具" inert={!!paste || !!samTarget}>
        <div className="canvas-edit-controls">
          <div className="tool-switch" role="group" aria-label="標注工具">
            <button className={!originalOnly && !panning && tool === "draw" ? "active" : ""} aria-pressed={!originalOnly && !panning && tool === "draw"} {...shortcuts.button("draw", "框選")} onClick={() => chooseTool("draw")} disabled={objectLocked} type="button"><span aria-hidden="true">▱</span> 框選 {studio && <kbd aria-hidden="true">{shortcuts.label("draw")}</kbd>}</button>
            {studio && (visibleTool("polygon") || tool === "polygon") && <button type="button" className={!originalOnly && !panning && tool === "polygon" ? "active" : ""}
              aria-pressed={!originalOnly && !panning && tool === "polygon"} disabled={editingDisabled || !showAnnotations || (draftingPolygon && tool!=="polygon")}
              onClick={() => chooseTool("polygon")} title="逐點繪製，點回首點閉合">
              <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6">
                <path d="M3 4 11 2 14 9 8 14 2 11Z" strokeLinejoin="round" />
                <circle cx="3" cy="4" r="1.6" fill="currentColor" />
              </svg> 多邊形
            </button>}
            <button className={!originalOnly && !panning && tool === "select" ? "active" : ""} aria-pressed={!originalOnly && !panning && tool === "select"} {...shortcuts.button("select", "選取")} onClick={() => chooseTool("select")} disabled={objectLocked} type="button"><span aria-hidden="true">↖</span> 選取 {studio && <kbd aria-hidden="true">{shortcuts.label("select")}</kbd>}</button>
            {studio && (visibleTool("pan") || panMode) && <button className={panning ? "active" : ""} aria-pressed={panning} aria-keyshortcuts={shortcuts.aria("togglePan")} title={`平移 · ${shortcuts.hint("togglePan")} 或按住${shortcuts.label("holdPan")}`} onClick={togglePan} type="button"><span aria-hidden="true">✥</span> 平移 <kbd aria-hidden="true">{shortcuts.label("togglePan")}</kbd></button>}
            {studio && (visibleTool("shapes") || primitive(tool)) && <select className="primitive-tools" title="更多圖形工具" aria-label="其他圖形" disabled={objectLocked || !showAnnotations}
              value={primitive(tool) ? tool : ""} onChange={e=>chooseTool(e.target.value as Primitive)}>
              <option value="" disabled>其他圖形</option>
              {Object.entries(primitiveLabels).map(([key,label])=><option key={key} value={key}>{label}</option>)}
            </select>}
          </div>
          {studio && visibleTool("sam") && sam && <button type="button" className="quiet-button" disabled={objectLocked || multiple || selectionLost || primitive(selection?.kind) || selection?.kind === "obb" ||
            (!!selectedId && !selection) || !!labelEditBlock(selection?.shape.label ?? activeLabel, editPolicy)} onClick={beginSam}>SAM 遮罩</button>}
          {onSegment && (!studio || visibleTool("segment")) && <button className="segmentation-link" type="button" title={segmentBlock || "送到 Segmentation 編修遮罩"} disabled={!!segmentBlock} onClick={onSegment}>↗ Segmentation</button>}
          {studio && (visibleTool("mask") || maskTool) && <details className="canvas-view-menu mask-controls">
            <summary>{tool === "mask-new" ? "新增遮罩" : tool === "brush" ? "筆刷" : tool === "erase" ? "橡皮擦" : "遮罩"}</summary>
            <div>
              <div className="mask-tools">
                {([["mask-new", "新增遮罩"], ["brush", "筆刷"], ["erase", "橡皮擦"]] as const).map(([mode, name]) =>
                  <button key={mode} className="quiet-button" type="button" aria-pressed={tool === mode}
                    disabled={objectLocked || multiple || (mode === "mask-new" ? !!labelEditBlock(activeLabel, editPolicy) : !selectedMask)}
                    onClick={e => {
                      e.currentTarget.closest("details")!.open = false;
                      chooseTool(mode);
                    }}>{name}</button>)}
              </div>
              <label>筆徑 <input type="range" aria-label="遮罩筆徑" min="1" max="256" value={maskDiameter}
                disabled={objectLocked || multiple} onChange={e => setMaskDiameter(Number(e.target.value))} /> {maskDiameter} px</label>
              <label>透明度 <input type="range" aria-label="遮罩透明度" min="0" max="100" value={maskOpacity}
                disabled={!showAnnotations} onChange={e => setMaskOpacity(Number(e.target.value))} /> {maskOpacity}%</label>
            </div>
          </details>}
          {!clipboard && classControls}
          {!studio && <>{centerAction}{cleanupAction}</>}
        </div>
        <div className="canvas-view-controls">
          {(!studio || visibleTool("history")) && <div className="canvas-history" role="group" aria-label="編輯歷程">
            <button className="quiet-button" aria-label="復原" {...shortcuts.button("undo", "復原")} onClick={undo} disabled={objectLocked || !history.past.length} type="button">↶</button>
            <button className="quiet-button" aria-label="重做" {...shortcuts.button("redo", "重做")} onClick={redo} disabled={objectLocked || !history.future.length} type="button">↷</button>
          </div>}
          {(!studio || visibleTool("zoom")) && <div className="zoom-controls" role="group" aria-label="影像縮放與平移">
            <button className="quiet-button" type="button" aria-label="縮小影像" {...shortcuts.button("zoomOut", "縮小影像")} onClick={() => zoomAround(zoom * 0.9)}>−</button>
            <span aria-live="polite">{Math.round(zoom * 100)}%</span>
            <button className="quiet-button" type="button" aria-label="放大影像" {...shortcuts.button("zoomIn", "放大影像")} onClick={() => zoomAround(zoom * 1.1)}>＋</button>
            <button className="quiet-button" type="button" {...shortcuts.button("fitImage", "顯示全圖")} onClick={fitImage}>全圖</button>
            {studio&&tileScale>1.05&&<span className="tile-controls">
              <button type="button" title="按原圖比例逐區檢查，區域之間保留重疊" aria-pressed={tile!==null} onClick={()=>tile===null?scanTile(0):fitImage()}>逐區</button>
              {tile!==null&&<><button type="button" disabled={!tile} aria-label="上一區" onClick={()=>scanTile(tile-1)}>‹</button>
                {tile+1}/{tileCols*tileRows}<button type="button" aria-label="下一區" disabled={tile>=tileCols*tileRows-1} onClick={()=>scanTile(tile+1)}>›</button></>}
            </span>}
            {!studio && viewUtilities}
          </div>}
          {studio ? <>{centerAction}<details className="canvas-view-menu">
            <summary>輔助</summary>
            <div>
              <div className="canvas-menu-grid" role="group" aria-label="影像檢視">
                <button className="quiet-button" aria-pressed={!originalOnly} onClick={() => chooseView(false)} type="button">標注結果</button>
                <button className="quiet-button" aria-pressed={originalOnly} disabled={draftingPolygon} onClick={() => chooseView(true)} type="button">原圖</button>
                <button className="quiet-button canvas-menu-wide" type="button" disabled={originalOnly || !imageUrl}
                  aria-pressed={split} onClick={event => {
                    event.currentTarget.closest("details")!.open = false;
                    setEnhance(true);
                    setSideBySide(!split);
                    canvasRef.current?.focus({preventScroll:true});
                  }}>{split ? "結束比較" : "左右比較"}</button>
                <button className="quiet-button canvas-menu-wide" aria-pressed={enhance && !originalOnly} {...shortcuts.button("toggleEnhancement", "對比強化")}
                  disabled={originalOnly || !imageUrl} onClick={() => setEnhance((current) => !current)} type="button">{recipe ? "切換顯示配方" : "強化對比與飽和度"}</button>
                {onOpenEnhancements && <button type="button" className="quiet-button canvas-menu-wide"
                  onClick={event => { event.currentTarget.closest("details")!.open = false; onOpenEnhancements(); }}>影像強化</button>}
              </div>
              {viewUtilities}{overlayControls}
              <div className="canvas-menu-grid" role="group" aria-label="選框與圖層">
                <button className="quiet-button" aria-label="選取上一個框" {...shortcuts.button("previousObject", "選取上一個框")} disabled={!canCycle} onClick={() => cycleSelection(-1)} type="button">上一框</button>
                <button className="quiet-button" aria-label="選取下一個框" {...shortcuts.button("nextObject", "選取下一個框")} disabled={!canCycle} onClick={() => cycleSelection(1)} type="button">下一框</button>
                <button className="quiet-button" {...shortcuts.button("lowerLayer", "移到最底層")} aria-describedby={multiple ? hintId : undefined}
                  disabled={objectLocked || layerIndex <= 0} onClick={() => moveLayer(false)} type="button">移到最底層</button>
                <button className="quiet-button" {...shortcuts.button("raiseLayer", "移到最上層")} aria-describedby={multiple ? hintId : undefined}
                  disabled={objectLocked || layerIndex < 0 || layerIndex === layerOrder.length - 1} onClick={() => moveLayer(true)} type="button">移到最上層</button>
              </div>
              {cleanupAction}
            </div>
          </details></> : overlayControls}
        </div>
      </div>
      <div ref={comparisonArea} className={split ? "comparison-area split" : "comparison-area"}>
      {split && <div ref={originalFrame} className="canvas-frame canvas-viewport comparison-original"
        onPointerDown={event => {
          const frame = frameRef.current;
          if (!frame || event.button > 1 || panRef.current || gestureRef.current) return;
          event.preventDefault();
          event.currentTarget.setPointerCapture(event.pointerId);
          panRef.current = {pointerId:event.pointerId, clientX:event.clientX, clientY:event.clientY,
            scrollLeft:frame.scrollLeft, scrollTop:frame.scrollTop};
        }}
        onLostPointerCapture={event => {
          if (panRef.current?.pointerId === event.pointerId) panRef.current = null;
        }}
        onPointerMove={event => {
          const pan = panRef.current, editor = frameRef.current;
          if (pan?.pointerId === event.pointerId && editor) {
            editor.scrollLeft = pan.scrollLeft + pan.clientX - event.clientX;
            editor.scrollTop = pan.scrollTop + pan.clientY - event.clientY;
            mirrorScroll();
          }
          mirrorPointer(event);
        }}>
        <div className="canvas-image-layers" style={{width:fitSize.width * zoom,height:fitSize.height * zoom}}>
          <img src={imageUrl} alt="原圖（唯讀）" draggable={false}/>
          <i aria-hidden="true" className="comparison-cursor" />
        </div>
      </div>}
      <div
        onPointerMove={split ? mirrorPointer : undefined}
        ref={frameRef}
        className={`canvas-frame canvas-viewport${zoom > 1 ? " zoomed" : ""}${panning ? " pan-mode" : ""}`}
        onScroll={() => {
          mirrorScroll();
          publishView();
          if (captionCount > 200) setCaptionScrollRevision((revision) => revision + 1);
        }}
      >
        {dimensions.width > 0 ? (
          <div className="canvas-image-layers" style={{ width: fitSize.width ? fitSize.width * zoom : dimensions.width, height: fitSize.height ? fitSize.height * zoom : dimensions.height }}>
          {split && <i aria-hidden="true" className="comparison-cursor" />}
          {samTarget && sam && comparisonArea.current?.parentElement && <SamInteraction connection={sam} target={samTarget}
            width={dimensions.width} height={dimensions.height} host={comparisonArea.current.parentElement} accept={acceptSam}
            close={() => { setSamTarget(null); canvasRef.current?.focus({ preventScroll: true }); }} />}
          <canvas inert={!!samTarget}
            ref={canvasRef}
            aria-label={showAnnotations ? "圖片與標注框" : "原始影像"}
            aria-describedby={hintId}
            aria-keyshortcuts={draftingPolygon ? `${shortcuts.aria("finishPolygon")} ${shortcuts.aria("cancelGesture")}` : undefined}
            className={!editingDisabled && tool !== "select" ? "annotation-canvas draw-mode" : "annotation-canvas"}
            width={dimensions.width}
            height={dimensions.height}
            style={fitSize.width && fitSize.height ? {
              width: "100%",
              height: "100%",
              maxWidth: "none",
              maxHeight: "none",
            } : undefined}
            onPointerDown={pointerDown}
            onClick={rememberEdge}
            onDoubleClick={insertVertex}
            onPointerMove={pointerMove}
            onPointerLeave={leaveImage}
            onPointerUp={pointerUp}
            onPointerCancel={(event) => cancelPointer(event.pointerId)}
            onLostPointerCapture={(event) => {
              const gesture = gestureRef.current;
              if (gesture?.kind !== "mask" || !gesture.encoding) cancelPointer(event.pointerId);
            }}
            onKeyDown={onKeyDown}
            onKeyUp={(event) => { if (["Shift", "c", "C"].includes(event.key)) setCompare(false); if (event.key === " ") releaseSpacePan(); }}
            onBlur={() => { setCompare(false); releaseSpacePan(); cancelPointer(); }}
            tabIndex={0}
          />
          {showOverlay && <svg className="canvas-outline-layer" aria-hidden="true" focusable="false"
            viewBox={`0 0 ${dimensions.width} ${dimensions.height}`} preserveAspectRatio="none" fill="none">
            {!originalOnly && heatLayer?.url && <image data-heatmap="" href={heatLayer.url} x={0} y={0}
              width={dimensions.width} height={dimensions.height} opacity={heatOpacity/100} pointerEvents="none"/>}
            {showAnnotations && objects.map(({ shape, id, boxIndex, anchor }) => {
              if (!isVisibleLabel(shape.label)) return null;
              const color = labelColor(shape.label).stroke;
              const box = boxes[boxIndex];
              const active = batch.ids.has(id) || (id === "draft" && boxIndex === selected);
              const mask = maskLayers.get(shape);
              if (mask) return <g key={id} ref={el => registerOutline(id, el)} data-shape-id={id} data-selected={active || undefined}>
                <image className="canvas-mask" x={mask.x} y={mask.y} width={mask.width} height={mask.height}
                  href={mask.href} opacity={maskOpacity / 100} style={{ imageRendering: "pixelated" }} />
                {active && <rect x={mask.x} y={mask.y} width={mask.width} height={mask.height}
                  stroke={color} strokeDasharray="4 3" strokeWidth={1.5} />}
              </g>;
              if (!box) return anchor && <g key={id} ref={el => registerOutline(id, el)} data-shape-id={id} stroke={color}
                data-selected={active || undefined} strokeWidth={active ? 2.5 : 1.5}
                fill={active && multiple ? color : "none"} fillOpacity={0.165}>
                <ShapeOutline shape={shape} pixel={displayPixel} />
              </g>;
              return <rect key={id} ref={el => registerOutline(id, el)} data-shape-id={id} data-selected={active || undefined} className="canvas-box"
                x={box.x} y={box.y} width={box.width} height={box.height}
                stroke={color} strokeWidth={active ? 2.5 : 1.5} fill={color} fillOpacity={active ? 0.165 : 0.086} />;
            })}
            {roi && showAnnotations && <rect className="roi-outline" x={roi[0]} y={roi[1]} width={roi[2]-roi[0]} height={roi[3]-roi[1]}
              fill="#357aff" fillOpacity={0.09} stroke="#164bd9" strokeWidth={2} strokeDasharray="6 4" vectorEffect="non-scaling-stroke" />}
            {preview && !pasteBlocked && <g className="paste-outlines" stroke="#1259bf" fill="#3284ff" fillOpacity={0.14} strokeWidth={2} strokeDasharray="6 3">
              {preview.shapes.map((shape, slot) => <ShapeOutline key={slot} shape={shape} />)}
            </g>}
            {suggestionShapes && <g className="canvas-suggestions-layer" stroke="#9265ee" strokeWidth={2} strokeDasharray="7 4">
              {suggestionShapes.map((shape, index) => isVisibleLabel(shape.label) &&
                (suggestionReview && typeof shape.candidate_id==="string" ?
                  <g key={shape.candidate_id} data-candidate-id={shape.candidate_id}
                    data-active={suggestionReview.active===shape.candidate_id}
                    strokeWidth={suggestionReview.active===shape.candidate_id ? 4 : 2}
                    stroke={suggestionReview.decisions[shape.candidate_id]==="accept" ? "#087e70" : "#9265ee"}
                    style={!editingDisabled && !panning ? {pointerEvents:"stroke",cursor:"pointer"} : undefined}
                    onClick={()=>suggestionReview.select(String(shape.candidate_id))}>
                    <ShapeOutline shape={shape} suggestion />
                  </g> : <ShapeOutline key={index} shape={shape} suggestion />))}
            </g>}
            {showAnnotations && !editingDisabled && selectedBox && isVisibleLabel(selectedBox.label) &&
              <g stroke={labelColor(selectedBox.label).caption} strokeWidth={1.5} fill="#fff">
                {resizeHandles(selectedBox).map(([name, x, y]) => <rect key={name} data-handle={name}
                  x={x - handleSize / 2} y={y - handleSize / 2} width={handleSize} height={handleSize} />)}
              </g>}
            {rotation && <g fill="#fff" stroke="#174da0" strokeWidth={1.5}>
              <line x1={rotation.mid[0]} y1={rotation.mid[1]} x2={rotation.knob[0]} y2={rotation.knob[1]} />
              <circle data-obb-rotate="" cx={rotation.knob[0]} cy={rotation.knob[1]} r={5*displayPixel} fill="#2463ba" stroke="#fff" />
              {!selectedBox && rotation.corners.map(([x,y],i) =>
                <circle key={i} data-obb-corner={i} cx={x} cy={y} r={4*displayPixel} />)}
            </g>}
            {showAnnotations && !editingDisabled && selection && vertices &&
              <g stroke={labelColor(selection.shape.label).caption} strokeWidth={1.5}>
                {vertices.map(([x, y], index) => <circle key={index} data-vertex-index={index}
                  data-vertex-active={index === selectedVertex || undefined} cx={x} cy={y}
                  r={(index === selectedVertex ? 5.5 : 3.5) * displayPixel}
                  fill={index === selectedVertex ? labelColor(selection.shape.label).caption : "#fff"}
                  stroke={index === selectedVertex ? "#fff" : undefined} />)}
              </g>}
            {showAnnotations && draftingPolygon && <g className="canvas-polygon-draft" stroke={activeColor.stroke}
              strokeWidth={2} strokeLinejoin="round" strokeLinecap="round">
              <polyline points={polygonPoints.join(" ")} fill={activeColor.stroke} fillOpacity={0.12} />
              <path ref={polygonPreview} strokeDasharray="5 4" />
              {polygonPoints.map(([x, y], index) =>
                <circle key={index} cx={x} cy={y} r={(index === 0 ? 5 : 3) * displayPixel}
                  fill={index === 0 ? "#fff" : activeColor.stroke} stroke={activeColor.caption} strokeWidth={1.5} />)}
            </g>}
            {maskTool && showAnnotations && !editingDisabled && !panning && <g className="mask-draft">
              <path ref={maskPreview} stroke={tool === "erase" ? "#fff" : selectedMask?.color ?? activeColor.stroke}
                strokeWidth={maskDiameter} strokeLinecap="round" strokeLinejoin="round" opacity={tool === "erase" ? 0.6 : maskOpacity / 100}
                style={{ vectorEffect: "none" }} />
              <circle ref={maskCursor} visibility="hidden" r={maskDiameter / 2} stroke="#fff" strokeWidth={1.5}
                style={{ filter: "drop-shadow(0 0 1px #172132)" }} />
            </g>}
            {crosshair && <g ref={guideRef} className="canvas-pointer-guide">
              <path d={guidePath} stroke="#000" strokeOpacity={0.42} strokeWidth={3} />
              <path d={guidePath} stroke="#fff" strokeOpacity={0.76} strokeWidth={1} />
            </g>}
          </svg>}
          {showLabels && showOverlay && <div className="canvas-caption-layer" aria-hidden="true">
            {(() => {
              const scale = (fitSize.width * zoom || dimensions.width) / dimensions.width;
              const frameBounds = frameRef.current?.getBoundingClientRect();
              const imageBounds = canvasRef.current?.getBoundingClientRect();
              const caption = (text: string, x: number, y: number, color: string, fontSize: number, padding: number, key: string) => {
                const height = fontSize + padding * 1.25;
                const left = Math.max(0, Math.min(x * scale, dimensions.width * scale));
                const top = Math.max(0, y * scale - height);
                // Cull off-screen captions for dense datasets. The horizontal margin is
                // deliberately generous because right-edge captions can shift left.
                if (captionCount > 200 && frameBounds?.width && imageBounds?.width) {
                  const margin = text.length * fontSize * 2 + padding * 2;
                  if (imageBounds.left + left + margin < frameBounds.left || imageBounds.left + left - margin > frameBounds.right ||
                      imageBounds.top + top + height < frameBounds.top || imageBounds.top + top > frameBounds.bottom) return null;
                }
                return <span key={key} className="canvas-caption" style={{
                  left, top, background: color,
                  fontSize, lineHeight: `${height}px`, paddingInline: padding,
                  transform: `translateX(min(0px, calc(100cqw - ${left}px - 100%)))`,
                }}>{text}</span>;
              };
              return <>
                {showAnnotations && objects.map(({ id, shape, boxIndex, anchor }) => {
                  const origin = boxes[boxIndex] ?? anchor;
                  if (!origin || !isVisibleLabel(shape.label)) return null;
                  return caption(`${shape.label}${shape.score == null ? "" : ` ${(shape.score * 100).toFixed(0)}%`}`,
                    origin.x, origin.y, labelColor(shape.label).caption,
                    studio ? 11 : Math.max(14, dimensions.width / 90) * scale,
                    studio ? 5 : 6 * scale, id);
                })}
                {suggestionShapes?.map((shape, index) => {
                  if (!isVisibleLabel(shape.label) || shape.points.length < 2) return null;
                  const [x, y] = shape.points[0];
                  const status=suggestionReview ? suggestionReview.decisions[String(shape.candidate_id)]==="accept" ? "已選 · " : "待確認 · " : "";
                  return caption(`${status}${shape.label}${suggestionDemo || shape.score == null ? "" : ` ${Math.round(shape.score * 100)}%`}`,
                    x, y, "#5c388c", studio ? 11 : Math.max(14, dimensions.width / 80) * scale,
                    studio ? 5 : 6 * scale, `suggestion-${index}`);
                })}
              </>;
            })()}
          </div>}
          </div>
        ) : <div className="image-loading">載入圖片中…</div>}
      </div>
      </div>
      {!studio && editError && <span role="alert">{editError}</span>}
      {studio && <div className="canvas-inspection-status">
        {useRecipe && (background.error ? <span role="alert">{background.error} 已顯示原圖。
          <button type="button" className="text-action" onClick={()=>setRetryPreview(n=>n+1)}>重試強化</button></span>
          : !background.image ? <span role="status">處理強化預覽中…</span>
          : background.converted ? <span>預覽已轉換為 8-bit RGB</span> : null)}
        {editError ? <span role="alert">{editError}</span> :
          <span aria-live="polite">{originalOnly ? "原圖檢視" : readOnly ? "唯讀" : panning ? "平移模式"
            : maskTool ? `${tool === "mask-new" ? "新增遮罩" : tool === "brush" ? "補畫" : "擦除"} · ${maskDiameter} px · Esc 取消本筆`
            : primitive(tool) ? primitiveLabels[tool] : tool === "roi" ? "拖曳選取模型預框區域" : tool === "polygon" ? `多邊形 · ${polygonPoints.length} 點 · ${polygonPoints.length >= 3 ? shortcuts.label("finishPolygon") + " 或點首點閉合" : "逐點繪製"}`
            : multiple ? `已選 ${batch.ids.size} 個 · ${shortcuts.label("deselect")} 清除選取`
            : rotation ? `${(rotation.angle*180/Math.PI).toFixed(1)}° · 拖曳藍點旋轉，按住 Shift 每次 15°`
            : primitive(selection?.kind) ? primitiveLabels[selection.kind] : vertices ? selectedVertex === null ? `多邊形 · ${vertices.length} 個頂點` : `已選頂點 ${selectedVertex + 1} / ${vertices.length}`
            : tool === "draw" ? "框選模式" : "選取模式"}</span>}
        {draftingPolygon && <button type="button" className="text-action" onClick={clearPolygonDraft}
          {...shortcuts.button("cancelGesture", "取消草稿")}>取消草稿</button>}
        <span aria-hidden="true">X, Y <output ref={coordinateRef} aria-live="off">—</output> px</span>
      </div>}
      {objectListTarget ? createPortal(objectList, objectListTarget) : objectList}
      {!originalOnly && heatmap && <div className="canvas-suggestions">
        <label><input type="checkbox" checked={showHeat} onChange={e=>setShowHeat(e.target.checked)}/>顯示熱圖（唯讀）</label>
        {showHeat && <label>透明度 <input type="range" min="0" max="100" aria-label="熱圖透明度"
          value={heatOpacity} onChange={e=>setHeatOpacity(e.target.valueAsNumber)}/>{heatOpacity}%</label>}
        {heatLayer?.error && <span role="alert">{heatLayer.error}</span>}
      </div>}
      {!originalOnly && suggestionShapes && suggestionShapes.length > 0 && <p className="canvas-suggestions" role="status">{suggestionDemo
        ? "操作範例：紫色虛線為示範框，不會寫入標注。"
        : `模型預覽：${suggestionShapes.length} 個建議（紫色虛線，尚未套用）`}</p>}
      <p className="canvas-hint" id={hintId}>{originalOnly ? "切換到標注結果後可編輯。" : readOnly ? readOnlyMessage ?? "此外部任務已完成，標注內容為唯讀。" : tool==="circle" ? "先點圓心，再點圓周。Esc 取消。" : tool==="point" ? "單擊影像放置一個點。" : tool==="line" ? "依序點選線段的兩端，Esc 取消。"
        : tool === "polygon"
        ? `點選至少三個頂點，按 ${shortcuts.label("finishPolygon")} 或點首點閉合，按 ${shortcuts.label("cancelGesture")} 取消草稿。`
        : multiple ? "拖曳已選物件或按方向鍵移動整組，按住 Shift 以方向鍵移動 10 px。請單選一個物件以修點、調整圖層或送到 Segmentation。" : selection?.kind==="circle" ? "拖曳圓心移動，拖曳圓周控制點調整半徑。" : selection && primitive(selection.kind) ? "拖曳圖形移動，拖曳線段端點修改，Delete 刪除物件。" : vertices
        ? selectedVertex === null
          ? `拖曳內部移動多邊形，雙擊邊線新增頂點。按 ${shortcuts.label("deleteSelection")} 刪除整個多邊形。`
          : `拖曳頂點調整輪廓，按 ${shortcuts.label("deleteSelection")} 刪除此點，按 ${shortcuts.label("deselect")} 回到整個多邊形。`
        : <>
        <span className="canvas-pointer-help">{studio && tool === "select" ? "Shift 點選可加入或取消選取，點空白處清除選取。" : "拖曳框選，按住 Shift 可框選重疊物件。"}Ctrl／⌘＋滾輪縮放。</span>
        <span className="canvas-touch-help">拖曳框選。切換到平移可拖動影像。</span>
      </>}</p>
      <details className="canvas-shortcuts">
        <summary>畫布快捷鍵</summary>
        <dl>
          {studio && <>
            <div><dt>換圖與保存</dt><dd><kbd>Enter</kbd> 保存並下一張 · <kbd>Shift＋Enter</kbd> 核驗並下一張 · <kbd>{shortcuts.hint("previousImage")}</kbd>／<kbd>{shortcuts.hint("nextImage")}</kbd> 上一張／下一張 · <kbd>{shortcuts.hint("nextPending")}</kbd> 下一張待標注 · <kbd>{shortcuts.hint("save")}</kbd> 保存 · <kbd>{shortcuts.hint("findImage")}</kbd> 搜尋影像 · <kbd>{shortcuts.hint("externalTool")}</kbd> 外部工具</dd></div>
            {classificationCount > 0 && <div><dt>整張影像分類</dt><dd><kbd>{shortcuts.label("classify", classificationCount)}</kbd> 套用影像分類</dd></div>}
          </>}
          {clipboard && <div><dt>物件與影像</dt><dd><kbd>{shortcuts.hint("copyVectors")}</kbd> 複製 · <kbd>{shortcuts.hint("pasteVectors")}</kbd> 預覽貼上 · 按住 <kbd>{shortcuts.hint("compareOriginal")}</kbd> 比較原始影像</dd></div>}
          <div><dt>框選類別</dt><dd><kbd>{shortcuts.label("assignLabel", availableLabels.length)}</kbd> 指派類別 · <kbd>{shortcuts.hint("findClass")}</kbd> 搜尋 · <kbd>{shortcuts.hint("previousClassResult")}</kbd>／<kbd>{shortcuts.hint("nextClassResult")}</kbd> 選擇 · <kbd>{shortcuts.hint("acceptClassResult")}</kbd> 套用 · <kbd>{shortcuts.hint("cancelClassSearch")}</kbd> 回到畫布</dd></div>
          <div><dt>工具與顯示</dt><dd><kbd>{shortcuts.hint("draw")}</kbd> 框選 · <kbd>{shortcuts.hint("select")}</kbd> 選取 · <kbd>{shortcuts.hint("togglePan")}</kbd> 平移 · <kbd>{shortcuts.hint("toggleLabels")}</kbd> 標籤 · <kbd>{shortcuts.hint("toggleCrosshair")}</kbd> 十字輔助線{studio && <> · <kbd>{shortcuts.hint("toggleEnhancement")}</kbd> 對比強化</>}</dd></div>
          <div><dt>縮放與平移</dt><dd><kbd>{shortcuts.hint("zoomIn")}</kbd>／<kbd>{shortcuts.hint("zoomOut")}</kbd> 縮放 · <kbd>{shortcuts.hint("fitImage")}</kbd> 顯示全圖 · <kbd>{shortcuts.hint("zoomSelection")}</kbd> 放大選取框 · 按住<kbd>{shortcuts.hint("holdPan")}</kbd>拖曳平移</dd></div>
          {studio && <div><dt>重疊框</dt><dd><kbd>{shortcuts.hint("previousObject")}</kbd> 或 <kbd>{shortcuts.hint("nextObject")}</kbd> 切換選框 · <kbd>{shortcuts.hint("lowerLayer")}</kbd> 或 <kbd>{shortcuts.hint("raiseLayer")}</kbd> 移到最底層或最上層 · 重複點擊同一處可輪選</dd></div>}
          <div><dt>微調框選</dt><dd>方向鍵移動 · <kbd>Alt</kbd>＋方向鍵調整大小 · 按住 <kbd>Shift</kbd> 加速 · <kbd>Alt</kbd> 拖曳把手可對稱縮放</dd></div>
          <div><dt>編輯</dt><dd><kbd>{shortcuts.hint("cancelGesture")}</kbd> 取消拖曳 · <kbd>{shortcuts.hint("deleteSelection")}</kbd> 刪除 · <kbd>{shortcuts.hint("undo")}</kbd> 復原 · <kbd>{shortcuts.hint("redo")}</kbd> 重做</dd></div>
        </dl>
      </details>
    </section>
  );
}
