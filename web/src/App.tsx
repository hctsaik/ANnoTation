import { WorkbenchLab } from "./WorkbenchLab";
import type { Setup } from "./labelPipeline";
import type { ViewerSession } from "./viewerSession";
import { AnnotationRecovery } from "./AnnotationRecovery";
import { AnnotationAssistant } from "./AnnotationAssistant";
import { preferences, usePreferenceSaving } from "./preferences";
import { WorkbenchPersonalization, useWorkMetrics } from "./WorkbenchPersonalization";
import { ProjectBoard, useProjects, updateProject } from "./ProjectBoard";
import { FirstRunPractice } from "./FirstRunPractice";
import { useWorkPosition } from "./workPosition";
import { QualityPanel } from "./QualityPanel";
import { SampleQueues, queueReason } from "./SampleQueues";
import type { Recipe, SampleResult } from "./api";
import { ExtensionPanel, type ExtensionAccessList } from "./ExtensionPanel";
import { EnhancementPanel } from "./EnhancementPanel";
import { displayMask } from "./maskBitmap";
import type { SamConnection } from "./InlineSamPanel";
import { WORK_STATES, type WorkAction, type CanvasView } from "./types";
import { StudioFiltersPanel, type StudioMode, type Region } from "./StudioControls";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { AnnotationCanvas } from "./AnnotationCanvas";
import { createWorkbenchShortcuts, defaultShortcuts, dispatchWorkbenchCommand, readShortcutBindings, workbenchDigit } from "./workbenchCommands";
import { ShortcutSettings } from "./ShortcutSettings";
import { CvReviewImport } from "./CvReviewImport";
import { ImageTools } from "./ImageTools";
import { closeReason, type WorkspaceOperation } from "./closeGuard";
import type { ShapeSelection } from "./editorDocument";
import { copyVectors, type VectorSnapshot } from "./batchEditing";
import { kindOf } from "./shapeGeometry";
import { ConfidenceFilter } from "./ConfidenceControls";
import { filterConfidenceItems, summarizeConfidence, type ConfidenceOptions } from "./confidenceFilter";
import { AnalysisSliceLibrary } from "./AnalysisSliceLibrary";
import { DatasetAnalysis, describeAnalysisFilters } from "./DatasetAnalysis";
import { DatasetReport, ExportHistory, ExportReport } from "./DatasetReport";
import { directoryDefaultPath, directoryName, directoryParams, DirectoryPathField, useDirectoryPicker } from "./DirectoryPathField";
import { ExternalToolControls } from "./ExternalToolControls";
import { ItemThumbnail } from "./ItemThumbnail";
import { ImageExtensions } from "./ImageExtensions";
import { ModelPanel } from "./ModelPanel";
import { ReviewGallery } from "./ReviewGallery";
import { ReviewGalleryDetail } from "./ReviewGalleryDetail";
import { ReviewProgress, type ReviewFilter } from "./ReviewProgress";
import { SaveConflictDialog } from "./SaveConflictDialog";
import { UnifiedAssetQueue } from "./UnifiedAssetQueue";
import { VideoTrackingPanel } from "./VideoTrackingPanel";
import { api, loadVersionedImageUrl } from "./api";
import { ImagePrefetch } from "./imagePrefetch";
import { isDesktopHost, isNativeAppHost, pickExecutable, returnToLv, type DirectorySelection } from "./host";
import { filterItems } from "./annotationModel";
import { downloadAnalysisCsv } from "./analysisCsv";
import { analyzeDataset, EMPTY_ANALYSIS_FILTERS, type AnalysisFilters } from "./datasetAnalysisModel";
import { nativeAppParent } from "./nativeAppParent";
import { openSegmentation, type SegmentationResult, type SegmentationTask } from "./segmentationHandoff";
import type { SavedAnalysisSlice } from "./savedAnalysisSlices";
import type { ModelOverlay, QueueModelPreviewRequest } from "./modelPreview";
import type { ExportHistoryEntry, ExportPolicy, ExportResult, ExportScope, IwiscTask, IwiscTenant, Item, LabelAnalysis, LocalSourcePreview, Manifest, PendingLvHandoff, RemoteDataset, Stage, Workspace } from "./types";

const STAGES: Array<{ id: Stage; label: string }> = [
  { id: "data", label: "資料集" },
  { id: "analysis", label: "分析" },
  { id: "workspace", label: "標注工作台" },
  { id: "review", label: "審核" },
  { id: "export", label: "匯出" },
];
const INSPECTOR_TABS = [
  { id: "objects", label: "物件" },
  { id: "model", label: "AI 預標注" },
  { id: "settings", label: "設定" },
] as const;
type InspectorTab = (typeof INSPECTOR_TABS)[number]["id"];
const NO_ITEMS: Item[] = [];

const FORMATS = [
  ["coco_json", "COCO JSON", "物件偵測"],
  ["yolo_txt", "YOLO txt", "物件偵測"],
  ["pascal_voc", "Pascal VOC", "物件偵測"],
  ["imagefolder", "ImageFolder", "影像分類"],
  ["csv", "CSV", "通用資料"],
] as const;

const EXPORT_EXCLUSION: Record<string, string> = {
  missing_image: "原始圖檔已移動或無法讀取",
  review_rejected: "審核退回，待修正",
  excluded: "人工排除",
  needs_review: "待確認，請檢查判定或原始檔",
  unsupported_mask: "所選格式無法保留像素遮罩",
  unsupported_annotation: "圖形或標籤不符合格式",
  missing_classification: "缺少整張圖片分類",
  unfinished_detection: "尚無有效框選或經審核的負樣本",
  unfinished: "尚未完成標注",
};

const REVIEW_ADVANCE_KEY = "annotation-review-auto-advance";
const REVIEW_GALLERY_PAGE_SIZE = 30;
const ITEM_PAGE_SIZE = 20;
const ANNOTATION_ADVANCE_KEY = "annotation-save-auto-advance";
const ANNOTATION_AUTO_SAVE_KEY = "annotation-auto-save";
const CLASSIFICATION_ADVANCE_KEY = "annotation-classification-auto-advance";
const WORKBENCH_LAYOUT_KEY = "annotation-workbench-layout";
// Keep this breakpoint aligned with the compact queue layout in annotation-studio.css.
const COMPACT_WORKBENCH_QUERY = "(max-width: 1100px)";
const EXPORT_OPTIONS_KEY = "annotation-export-options";
const DEFAULT_EXPORT_SPLIT = { train: 70, val: 15, test: 15, stratified: true };
const LOCAL_IMAGE_EXTENSIONS = [".jpg", ".jpeg", ".png", ".bmp", ".webp", ".tif", ".tiff"];
const DEFAULT_CONFIDENCE: ConfidenceOptions = { mode: "all", percentile: 20, threshold: 50, sortLowest: false, rangeMin: 40, rangeMax: 60 };
const TOOL_NAMES: Record<string, string> = { "x-anylabeling": "X-AnyLabeling", labelme: "LabelMe", isat: "ISAT-SAM" };
type DataPanel = "source" | "labels" | "queue" | "video";
type FolderAccess = "checking" | "failed" | "path" | "grant";

function localFolderParams(folder: DirectorySelection, access: FolderAccess) {
  if (access === "checking" || access === "failed") return null;
  if (typeof folder === "string") {
    return access === "path" && folder.trim() ? { folder_path: folder.trim() } : null;
  }
  return /^[a-zA-Z0-9_-]{1,128}$/.test(folder.grantId) ? { folder_grant_id: folder.grantId } : null;
}

const REVIEW_STATUS_LABELS = { pending: "待審查", approved: "已核准", rejected: "已退回" };

function readExportOptions() {
  const policy: ExportPolicy = "streamlit";
  const defaults = { formats: ["coco_json"], enableSplit: false, split: DEFAULT_EXPORT_SPLIT, policy };
  try {
    const saved = JSON.parse(preferences.getItem(EXPORT_OPTIONS_KEY) ?? "{}");
    const valid = new Set<string>(FORMATS.map(([format]) => format));
    const formats = Array.isArray(saved.formats) ? saved.formats.filter((format: unknown) => typeof format === "string" && valid.has(format)) : defaults.formats;
    const candidate = saved.split;
    const split = candidate && [candidate.train, candidate.val, candidate.test].every((value) => Number.isInteger(value) && value >= 0 && value <= 100)
      ? { train: candidate.train, val: candidate.val, test: candidate.test, stratified: candidate.stratified !== false }
      : defaults.split;
    return { formats: [...new Set<string>(formats)], enableSplit: saved.enableSplit === true, split,
      policy: saved.policy === "qualified" ? "qualified" as const : policy };
  } catch {
    return defaults;
  }
}

function lines(value: string) {
  return [...new Set(value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean))];
}

function reviewKey(manifestId: string) {
  return `annotation-review-confirmed:${manifestId}`;
}

function shortError(error: unknown) {
  return error instanceof Error ? error.message : "本機服務發生錯誤";
}

function imageDisplayName(item: Pick<Item, "name" | "relative_folder">) {
  return item.relative_folder ? `${item.relative_folder}/${item.name}` : item.name;
}

type WorkbenchPanel = "queue" | "inspector";

function useWorkbenchPanels(active: boolean, focused: boolean) {
  const [media] = useState(() => window.matchMedia?.(COMPACT_WORKBENCH_QUERY));
  const [compact, setCompact] = useState(Boolean(media?.matches));
  const [desktop, setDesktop] = useState(() => ({
    queue: preferences.getItem("annotation-panel-queue") !== "closed",
    inspector: preferences.getItem("annotation-panel-inspector") !== "closed",
  }));
  // The narrow queue floats over the image. Keep its transient state separate from the desktop layout.
  const [drawers, setDrawers] = useState({ queue: false, inspector: true });
  const visible = compact ? drawers : desktop;
  const queueOpen = !active || (!focused && visible.queue);
  const inspectorOpen = !active || (!focused && visible.inspector);
  const queue = useRef<HTMLElement>(null);
  const inspector = useRef<HTMLElement>(null);
  const queueToggle = useRef<HTMLButtonElement>(null);
  const inspectorToggle = useRef<HTMLButtonElement>(null);
  const opening = useRef<WorkbenchPanel | null>(null);

  const show = useCallback((panel: WorkbenchPanel, open: boolean) => {
    if (compact) {
      setDrawers((current) => ({ ...current, [panel]: open }));
    } else {
      setDesktop((current) => ({ ...current, [panel]: open }));
      preferences.setItem(`annotation-panel-${panel}`, open ? "open" : "closed");
    }
  }, [compact]);

  useEffect(() => {
    if (!media) return;
    const resize = () => setCompact(media.matches);
    media.addEventListener("change", resize);
    return () => media.removeEventListener("change", resize);
  }, [media]);

  useLayoutEffect(() => {
    if (!active || focused) return;
    if (compact && opening.current) {
      const target = opening.current === "queue" ? queue.current : inspector.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
      opening.current = null;
      target?.focus({ preventScroll: true });
      target?.scrollIntoView({ block: "nearest" });
    }
    if (!queueOpen && queue.current?.contains(document.activeElement)) queueToggle.current?.focus();
    if (!inspectorOpen && inspector.current?.contains(document.activeElement)) inspectorToggle.current?.focus();
  }, [active, compact, focused, queueOpen, inspectorOpen]);

  useEffect(() => {
    if (!active || !compact || focused) return;
    function dismiss(event: PointerEvent) {
      if (!queueOpen || !(event.target instanceof Element) || queue.current?.contains(event.target)
          || queueToggle.current?.contains(event.target) || event.target.closest(".canvas-focus-toggle")) return;
      show("queue", false);
    }
    window.addEventListener("pointerdown", dismiss);
    return () => window.removeEventListener("pointerdown", dismiss);
  }, [active, compact, focused, queueOpen, show]);

  function toggle(panel: WorkbenchPanel) {
    const open = !visible[panel];
    if (compact && open) opening.current = panel;
    show(panel, open);
  }

  return { compact, queueOpen, inspectorOpen, queue, inspector, queueToggle, inspectorToggle, show, toggle };
}

export default function App({ viewer }: { viewer?: ViewerSession } = {}) {
  const [newViewerLabel, setNewViewerLabel] = useState("");
  const [viewerLabels, setViewerLabels] = useState<string[]>([]);
  const [pinProject, setPinProject] = useState("");
  const [pinned, setPinned] = useState(false);
  const desktopHost = isDesktopHost();
  const filePickerHost = desktopHost || isNativeAppHost();
  const directoryPicker = useDirectoryPicker();
  const [practice, setPractice] = useState(false);
  const [manifests, setManifests] = useState<Manifest[]>([]);
  const [manifestId, setManifestId] = useState("");
  const [lockedLabels, setLockedLabels] = useState<ReadonlySet<string>>(() => new Set());
  const [workspace, setWorkspace] = useState<Workspace | null>(null);
  const [requestedManifest] = useState(() => isNativeAppHost()
    ? new URLSearchParams(window.location.search).get("manifest_id") : null);
  const assignedLvHandoff = requestedManifest === manifestId && workspace?.manifest_id === manifestId
    ? workspace.lv_handoff_id : null;
  const [stage, setStage] = useState<Stage>("workspace");
  const [analysisVisited, setAnalysisVisited] = useState(false);
  const [analysisPanel, setAnalysisPanel] = useState<"samples" | "report">("samples");
  const [analysisFilters, setAnalysisFilters] = useState<AnalysisFilters>(EMPTY_ANALYSIS_FILTERS);
  const [analysisScope, setAnalysisScope] = useState<{ ids: ReadonlySet<string>; name?: string } | null>(null);
  const [analysisSelectedId, setAnalysisSelectedId] = useState("");
  const analysisScrollTop = useRef(0);
  const [loading, setLoading] = useState(true);
  const [operation, setOperation] = useState<WorkspaceOperation>(null);
  const blockingOperation = operation !== null;
  const [imageLoading, setImageLoading] = useState(false);
  const [gestureActive, setGestureActive] = useState(false);
  const [closeWarning, setCloseWarning] = useState<string | null>(null);
  const advanceAfterSave = useRef<null | { item: string; next: string; revision: number }>(null);
  const [savingInPlace, setSavingInPlace] = useState(false);
  const [saveConflict, setSaveConflict] = useState<"pending" | "comparing" | null>(null);
  const busy = !!viewer?.saving || blockingOperation || gestureActive || savingInPlace || saveConflict === "comparing";
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const position = useWorkPosition(setNotice);
  const returnedObject = useRef<{manifest: string; item: string; index: number} | null>(null);
  const [segmentationAvailable, setSegmentationAvailable] = useState(false);
  const [fallbackRequest, setFallbackRequest] = useState<{ item: string; id?: string }>();
  const [segmentationActive, setSegmentationActive] = useState(false);
  const segmentationTask = useRef<(SegmentationTask & {view?: CanvasView; activeLabel?: string}) | null>(null);
  const segmentationWorking = useRef(false);
  const receiveSegmentationResult = useRef<(result: SegmentationResult) => Promise<void>>(async () => {});
  const [panel, setPanel] = useState<DataPanel>("source");
  const [videoVisited, setVideoVisited] = useState(false);
  const [videoDirty, setVideoDirty] = useState(false);
  const [requestedVideoSession, setRequestedVideoSession] = useState("");
  const [sourceMode, setSourceMode] = useState<"local" | "remote" | "iwisc">("local");
  const [sourceFolder, setFolderPath] = useState<DirectorySelection>("");
  const [folderAccess, setFolderAccess] = useState<FolderAccess>("checking");
  const [folderWarning, setFolderWarning] = useState("");
  const [lvHandoffId, setLvHandoffId] = useState("");
  const [recursive, setRecursive] = useState(true);
  const [imageExtensions, setImageExtensions] = useState(LOCAL_IMAGE_EXTENSIONS);
  const [localSourcePreview, setLocalSourcePreview] = useState<{ key: string; result: LocalSourcePreview } | null>(null);
  const [pendingLvHandoffs, setPendingLvHandoffs] = useState<PendingLvHandoff[]>([]);
  const offeredLvHandoff = useRef("");
  const [remoteServiceUrl, setRemoteServiceUrl] = useState("");
  const [remoteDatasets, setRemoteDatasets] = useState<RemoteDataset[]>([]);
  const [remoteDatasetId, setRemoteDatasetId] = useState("");
  const [overwriteRemote, setOverwriteRemote] = useState(false);
  const [iwiscTenants, setIwiscTenants] = useState<IwiscTenant[]>([]);
  const [iwiscTenantId, setIwiscTenantId] = useState("");
  const [iwiscUserId, setIwiscUserId] = useState("");
  const [iwiscTasks, setIwiscTasks] = useState<IwiscTask[]>([]);
  const [iwiscTasksLoaded, setIwiscTasksLoaded] = useState(false);
  const [selectedIwiscAntId, setSelectedIwiscAntId] = useState("");
  const [iwiscTaskPage, setIwiscTaskPage] = useState(0);
  const [newIwiscName, setNewIwiscName] = useState("");
  const [newIwiscUrl, setNewIwiscUrl] = useState("");
  const [newIwiscFormat, setNewIwiscFormat] = useState("coco");
  const [newIwiscToken, setNewIwiscToken] = useState("");
  const [newIwiscResultPath, setNewIwiscResultPath] = useState("");
  const [newIwiscResultMethod, setNewIwiscResultMethod] = useState("POST");
  const [newIwiscResultTaskId, setNewIwiscResultTaskId] = useState("task_id");
  const [iwiscWorkerId, setIwiscWorkerId] = useState("");
  const [iwiscFinalClass, setIwiscFinalClass] = useState({ taskId: "", label: "" });
  const [selectedId, setSelectedId] = useState("");
  const [canvasRevision, setCanvasRevision] = useState(0);
  const [thumbnailRevision, setThumbnailRevision] = useState(0);
  const [studioMode, setStudioMode] = useState<StudioMode>("label");
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [region, setRegion] = useState<{ item: string; bounds: Region } | null>(null);
  const [fast,setFast]=useState(false);
  const [lab,setLab]=useState(false);
  const pipeline=useRef<Setup|undefined>(undefined);
  useEffect(()=>{setLab(false);setFast(false);},[manifestId,stage]);
  const [canvasFocus, setCanvasFocus] = useState(false);
  const [shortcutBindings, setShortcutBindings] = useState(readShortcutBindings);
  const shortcuts = useMemo(() => stage === "workspace" ? createWorkbenchShortcuts(shortcutBindings) : defaultShortcuts,
    [stage, shortcutBindings]);
  const panels = useWorkbenchPanels(stage === "workspace", canvasFocus);
  const { queue: itemSidebar, queueOpen, inspectorOpen, compact, show: showPanel } = panels;
  const [workbenchLayout, setWorkbenchLayout] = useState(() => {
    const saved = preferences.getItem(WORKBENCH_LAYOUT_KEY);
    return saved === "standard" || saved === "balanced" ? saved : "image";
  });
  const [displayRecipe, setDisplayRecipe] = useState<{manifest: string; recipe: Recipe} | null>(null);
  const extensionPanel = useRef<HTMLDetailsElement>(null);
  function openExtensions() {
    setCanvasFocus(false);
    showPanel("inspector", true);
    setInspector("settings");
    if (extensionPanel.current) extensionPanel.current.open = true;
    requestAnimationFrame(() => extensionPanel.current?.querySelector("summary")?.focus());
  }
  const recipePanel = useRef<HTMLDetailsElement>(null);
  const [recipeList,setRecipeList]=useState<{id:string;rows:import("./api").SavedRecipe[]}>();
  const onRecipes=useCallback((rows:import("./api").SavedRecipe[])=>setRecipeList({id:manifestId,rows}),[manifestId]);
  const [extensionAccess,setExtensionAccess]=useState<ExtensionAccessList>({});
  const [extensionsOpen,setExtensionsOpen]=useState(false);
  const [inspector, setInspector] = useState<InspectorTab>("objects");
  const [queuePreviewRequest, setQueuePreviewRequest] = useState<(QueueModelPreviewRequest & { manifestId: string }) | null>(null);
  const [objectListTarget, setObjectListTarget] = useState<HTMLDivElement | null>(null);
  const activeClassByManifest = useRef(new Map<string, string>());
  const resumeCanvasFor = useRef<{ itemId: string; from: Element | null } | null>(null);
  const resumeQueueFor = useRef("");
  const pendingSearchFocus = useRef(false);
  const editorColumn = useRef<HTMLElement>(null);
  const [detail, setDetail] = useState<Awaited<ReturnType<typeof api.detail>> | null>(null);
  const [qualityFocus,setQualityFocus]=useState<{item:string;id:string}>();
  const locateQuality=useCallback((id:string)=>setQualityFocus({item:selectedId,id}),[selectedId]);
  const [canvasOrder,setCanvasOrder]=useState<{item:string;revision:number;ids:readonly string[]}>();
  const setCanvasShapeIds=useCallback((ids:readonly string[])=>setCanvasOrder({item:selectedId,revision:canvasRevision,ids}),[selectedId,canvasRevision]);
  const canvasReady=canvasOrder?.item===selectedId && canvasOrder.revision===canvasRevision;
  const canvasShapeIds=canvasReady ? canvasOrder.ids : [];
  const [shapeSelection, setShapeSelection] = useState<ShapeSelection | null>(null);
  const [vectorSnapshot, setVectorSnapshot] = useState<VectorSnapshot | null>(null);
  const [copyError, setCopyError] = useState<string | null>(null);
  const [canvasHandoffBlock, setCanvasHandoffBlock] = useState("");
  const [imagePrefetch] = useState(() => new ImagePrefetch());
  const [imageReload, setImageReload] = useState(0);
  const [imageFailed, setImageFailed] = useState(false);
  const [imageUrl, setImageUrl] = useState("");
  const replacementImageUrl = useRef("");
  const [dirty, setDirty] = useState(false);
  const annotationSaveInFlight = useRef(false);
  const annotationSession = useRef(0);
  const annotationEditRevision = useRef(0);
  const autoSaveFailedRevision = useRef(-1);
  const backgroundRefreshInFlight = useRef(false);
  const backgroundRefreshScope = useRef({ manifestId: "", selectedId: "", blocked: true });
  const lastImageByManifest = useRef(new Map<string, string>());
  const [search, setSearch] = useState("");
  const searchInput = useRef<HTMLInputElement>(null);
  const [statusFilter, setStatusFilter] = useState("all");
  const [classificationFilter, setClassificationFilter] = useState("all");
  const [confidenceState, setConfidenceState] = useState<{ manifestId: string; value: ConfidenceOptions; ready: boolean }>({
    manifestId: "", value: DEFAULT_CONFIDENCE, ready: false,
  });
  const [sampleState,setSampleState]=useState<{manifest:string;result:SampleResult}>();
  const sample=stage==="workspace" && sampleState?.manifest===manifestId ? sampleState.result : undefined;
  const confidenceWrites = useRef<Promise<void>>(Promise.resolve());
  const confidenceSettings = confidenceState.manifestId === manifestId ? confidenceState.value : DEFAULT_CONFIDENCE;
  const confidenceReady = Boolean(manifestId) && confidenceState.manifestId === manifestId && confidenceState.ready;
  const [labelFilter, setLabelFilter] = useState("all");
  const [reviewObjectFilter, setReviewObjectFilter] = useState("all");
  const [page, setPage] = useState(0);
  const [labelsText, setLabelsText] = useState("");
  const [classificationLabelsText, setClassificationLabelsText] = useState("");
  const [tool, setTool] = useState("x-anylabeling");
  const cvReportPicker = useRef<HTMLInputElement>(null);
  const [toolExecutable, setToolExecutable] = useState("");
  const [externalToolSessionRevision, setExternalToolSessionRevision] = useState(0);
  const [classification, setClassification] = useState("");
  const classificationCard = useRef<HTMLElement>(null);
  const classificationWriteInFlight = useRef(false);
  const [classificationAutoAdvance, setClassificationAutoAdvance] = useState(() => preferences.getItem(CLASSIFICATION_ADVANCE_KEY) !== "false");
  const [reviewComment, setReviewComment] = useState("");
  const reviewDrafts = useRef(new Map<string, string>());
  const [reviewAutoAdvance, setReviewAutoAdvance] = useState(() => preferences.getItem(REVIEW_ADVANCE_KEY) === "true");
  const [annotationAutoAdvance, setAnnotationAutoAdvance] = useState(() => preferences.getItem(ANNOTATION_ADVANCE_KEY) === "true");
  const [annotationAutoSave, setAnnotationAutoSave] = useState(false);
  const [savingAutoSavePreference, setSavingAutoSavePreference] = useState(false);
  const [autoSavePreferenceError, setAutoSavePreferenceError] = useState("");
  const supportsAutoSavePreference = useRef(false);
  const [reviewGallery, setReviewGallery] = useState(true);
  const [reviewGalleryTarget, setReviewGalleryTarget] = useState<{ manifestId: string; itemId: string } | null>(null);
  const [lastReview, setLastReview] = useState<{ manifestId: string; itemId: string; name: string } | null>(null);
  const reviewWriteInFlight = useRef(false);
  const [reviewConfirmed, setReviewConfirmed] = useState(false);
  const [labelAnalysis, setLabelAnalysis] = useState<LabelAnalysis | null>(null);
  const [renameFrom, setRenameFrom] = useState("");
  const [renameTo, setRenameTo] = useState("");
  const [mergeFrom, setMergeFrom] = useState<string[]>([]);
  const [mergeTo, setMergeTo] = useState("");
  const [modelOverlay, setModelOverlay] = useState<ModelOverlay | null>(null);
  const [exportOptions] = useState(readExportOptions);
  const [exportFormats, setExportFormats] = useState(exportOptions.formats);
  const [exportPolicy, setExportPolicy] = useState<ExportPolicy>(exportOptions.policy);
  const [exportApprovedOnly, setExportApprovedOnly] = useState(false);
  const [exportFolder, setExportDir] = useState<DirectorySelection>("");
  const exportDir = directoryName(exportFolder);
  const [allowPartial, setAllowPartial] = useState(false);
  const [enableSplit, setEnableSplit] = useState(exportOptions.enableSplit);
  const [split, setSplit] = useState(exportOptions.split);
  const [exportResult, setExportResult] = useState<ExportResult | null>(null);
  const [exportScope, setExportScope] = useState<ExportScope | null>(null);
  const checkedExportRevision = useRef("");
  const [exportScopeError, setExportScopeError] = useState("");
  const [exportScopeRefresh, setExportScopeRefresh] = useState(0);
  const [exportHistory, setExportHistory] = useState<ExportHistoryEntry[]>([]);
  const maskExportBlocked = exportPolicy === "streamlit" && Boolean(exportScope?.mask_conflicts?.length);
  const exportConfirmationCount = exportScope?.confirmation_items ?? exportScope?.excluded_items ?? 0;

  useEffect(() => {
    try {
      preferences.setItem(EXPORT_OPTIONS_KEY, JSON.stringify({ formats: exportFormats, enableSplit, split, policy: exportPolicy }));
    } catch {
      // Export options still apply in the current tab when browser storage is unavailable.
    }
  }, [exportFormats, enableSplit, split, exportPolicy]);

  useEffect(() => {
    if (folderAccess !== "checking") return;
    let active = true;
    api.requiresFolderGrant().then((required) => {
      // Older NativeApp services may not advertise the grant requirement.
      if (active) setFolderAccess((required ?? isNativeAppHost()) ? "grant" : "path");
    }).catch(() => {
      if (active) setFolderAccess("failed");
    });
    return () => { active = false; };
  }, [folderAccess]);

  async function renewFolder() {
    const selected = await directoryPicker.pick("dataset");
    if (!selected) return false;
    if (typeof selected === "string" || !selected.grantId) throw new Error("請從 NativeApp 選取原影像資料夾。");
    await api.renewFolder(manifestId, selected.grantId);
    setWorkspace(old => old?.manifest_id === manifestId ? { ...old, folder_access: "authorized" } : old);
    setError("");
    setNotice("已重新授權原影像資料夾，工作位置與標註已保留。");
    return true;
  }

  async function choosePath(kind: "dataset" | "export" | "tool") {
    try {
      if (kind === "tool") {
        const executable = isNativeAppHost()
          ? await api.pickLocalFile("executable", toolExecutable || undefined)
          : await pickExecutable(toolExecutable || undefined);
        if (executable !== null) setToolExecutable(executable);
        return;
      }
      const current = kind === "dataset" ? sourceFolder : exportFolder;
      const selected = await directoryPicker.pick(kind, directoryDefaultPath(current));
      if (selected === null) return;
      if (kind === "dataset") {
        if (!localFolderParams(selected, folderAccess)) {
          setFolderWarning("未取得資料夾授權，請在 NativeApp 重新選擇。");
          return;
        }
        setFolderWarning("");
        setFolderPath(selected);
        setLvHandoffId("");
      } else setExportDir(selected);
    } catch (reason) {
      setError(shortError(reason));
    }
  }

  useEffect(() => {
    let active = true;
    if (viewer) {
      // No bookmark writes or autosave back to the user's existing dataset.
      setManifests([{ manifest_id: viewer.manifest, name: "Viewer 補標", item_count: 1,
        created_at: "", source_type: "cv_review" }]);
      setManifestId(viewer.manifest);
      setOperation("reading");
      setLoading(false);
      activeClassByManifest.current.set(viewer.manifest, viewer.annotation.shapes[0]?.label ?? viewer.labels[0]);
      resumeCanvasFor.current = { itemId: viewer.item, from: document.activeElement };
      return;
    }
    api.manifests().then(({ manifests: found, resume, annotation_auto_save }) => {
      if (!active) return;
      supportsAutoSavePreference.current = annotation_auto_save !== undefined;
      setAnnotationAutoSave(annotation_auto_save === undefined
        ? preferences.getItem(ANNOTATION_AUTO_SAVE_KEY) !== "false" : annotation_auto_save === true);
      if (annotation_auto_save === null) setAutoSavePreferenceError("無法讀取上次的設定，已暫停自動保存。請重新勾選以啟用。");
      position.enabled.current = resume !== undefined;
      // A newly assigned NativeApp/LV batch always takes precedence over an older bookmark.
      const initial = requestedManifest === null ? found[0] : found.find(m => m.manifest_id === requestedManifest);
      if (resume && resume.manifest_id === initial?.manifest_id) {
        lastImageByManifest.current.set(resume.manifest_id, resume.item_id);
        activeClassByManifest.current.set(resume.manifest_id, resume.label);
        position.latest.current = resume;
        position.remember(resume);
      }
      setManifests(found);
      if (initial) {
        // Hand the pending read to the workspace before clearing the startup guard.
        setOperation("reading");
        setManifestId(initial.manifest_id);
      } else {
        if (requestedManifest !== null) setError("找不到指定的 LV 批次，請回 LV 重新開啟。");
        setStage("data");
      }
      setLoading(false);
    }).catch((reason: unknown) => {
      if (!active) return;
      setError(shortError(reason));
      setLoading(false);
    });
    return () => { active = false; };
  }, []);

  const preferenceSaving = usePreferenceSaving();
  const projects = useProjects(manifestId);
  const baseCloseReason = closeReason({
    operation, gestureActive, segmentationActive, dirty, videoDirty,
    saving: preferenceSaving || savingInPlace || annotationSaveInFlight.current || savingAutoSavePreference,
    reviewPending: reviewDrafts.current.size > 0,
    loading: loading || imageLoading,
  });
  const reasonToStay = lab ? "請先關閉標註工具箱。" : baseCloseReason;
  const currentCloseReason = useRef(reasonToStay);
  const nativeReady = useRef(false);

  useLayoutEffect(() => {
    currentCloseReason.current = reasonToStay;
    // The close hint belongs to this reason only. Never dismiss a save error here.
    setCloseWarning(null);
    if (!reasonToStay) return;
    const warnBeforeLeaving = (event: BeforeUnloadEvent) => {
      setCloseWarning(reasonToStay);
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warnBeforeLeaving);
    return () => window.removeEventListener("beforeunload", warnBeforeLeaving);
  }, [reasonToStay]);

  useLayoutEffect(() => {
    // A later visit to the same item is a different editing session too.
    annotationSaveInFlight.current = false;
    autoSaveFailedRevision.current = -1;
    setSavingInPlace(false);
    setSaveConflict(null);
    setCopyError(null);
    setDirty(false);
    return () => { annotationSession.current += 1; };
  }, [manifestId, selectedId]);

  useEffect(() => {
    if (!annotationAutoSave || savingAutoSavePreference || stage !== "workspace" || !dirty || !manifestId || !detail || detail.item.item_id !== selectedId
      || workspace?.iwisc_task?.ant_active === 2 || busy || saveConflict
      || autoSaveFailedRevision.current === annotationEditRevision.current) return;
    const editRevision = annotationEditRevision.current;
    const timer = window.setTimeout(() => {
      if (annotationEditRevision.current === editRevision) void saveInPlace(true);
    }, 900);
    return () => window.clearTimeout(timer);
  }, [annotationAutoSave, savingAutoSavePreference, stage, dirty, detail, manifestId, selectedId, workspace?.iwisc_task?.ant_active, busy, saveConflict]);

  useLayoutEffect(() => {
    receiveSegmentationResult.current = applySegmentationResult;
  });

  useEffect(() => {
    const host = nativeAppParent();
    if (!host) return;
    const { matches, send } = host;

    function receive(event: MessageEvent) {
      if (!matches(event)) return;
      const message = event.data;
      if (message?.type === "NATIVEAPP_CLOSE_REQUEST") {
        const requestId = message.request_id;
        if (typeof requestId !== "string" || !/^[\w.:-]{1,128}$/.test(requestId)) return;
        const reason = currentCloseReason.current;
        if (reason) setCloseWarning(reason);
        send({ type: "NATIVEAPP_CLOSE_RESULT", request_id: requestId, allow: reason === null });
      } else if (message?.type === "NATIVEAPP_SEGMENTATION_CAPABILITIES") {
        setSegmentationAvailable(message.available === true);
      } else if (message?.type === "NATIVEAPP_SEGMENTATION_CANCELLED" && segmentationTask.current?.taskId === message.taskId) {
        segmentationTask.current = null;
        setSegmentationActive(false);
        setNotice("已結束 Segmentation 編修。");
      } else if (message?.type === "NATIVEAPP_SEGMENTATION_APPLY" && typeof message.taskId === "string") {
        const respond = (ok: boolean, error?: string) => send({
          type: "NATIVEAPP_SEGMENTATION_APPLY_RESULT", taskId: message.taskId, ok, error,
        });
        void receiveSegmentationResult.current(message).then(() => respond(true), (reason: unknown) => respond(false, shortError(reason)));
      }
    }
    window.addEventListener("message", receive);
    if (!nativeReady.current) {
      nativeReady.current = true;
      send({ type: "NATIVEAPP_READY", capabilities: ["close_prompt"] });
      send({ type: "NATIVEAPP_SEGMENTATION_CAPABILITY_REQUEST" });
    }
    return () => window.removeEventListener("message", receive);
  }, []);

  function focusImageSearch() {
    searchInput.current?.focus();
    searchInput.current?.select();
  }

  useLayoutEffect(() => {
    if (pendingSearchFocus.current && queueOpen) {
      pendingSearchFocus.current = false;
      focusImageSearch();
    }
    if (resumeQueueFor.current && resumeQueueFor.current === selectedId) {
      resumeQueueFor.current = "";
      if (queueOpen) {
        const current = itemSidebar.current?.querySelector<HTMLButtonElement>('.item-row[aria-current="true"]');
        current?.focus({ preventScroll: true });
        current?.scrollIntoView({ block: "nearest" });
      }
    }
  }, [queueOpen, selectedId]);

  useEffect(() => {
    if (sourceMode !== "iwisc") return;
    let active = true;
    api.iwiscTenants().then(({ tenants }) => {
      if (!active) return;
      setIwiscTenants(tenants);
      setIwiscTenantId((current) => tenants.some((tenant) => tenant.tenant_id === current)
        ? current : tenants[0]?.tenant_id ?? "");
      setError("");
    }).catch((reason: unknown) => {
      if (active) setError(shortError(reason));
    });
    return () => { active = false; };
  }, [sourceMode]);

  useEffect(() => {
    if (!manifestId) {
      setWorkspace(null);
      return;
    }
    let active = true;
    setOperation("reading");
    setError("");
    api.workspace(manifestId, {}).then((value) => {
      if (!active) return;
      setWorkspace(value);
      setLabelsText(value.labels.join("\n"));
      setClassificationLabelsText(value.classification_labels.join("\n"));
      setTool(value.annotation_tool);
      const previousItem = lastImageByManifest.current.get(manifestId);
      const position = Math.max(0, value.items.findIndex((item) => item.item_id === previousItem));
      const itemId = value.items[position]?.item_id ?? "";
      setImageLoading(Boolean(itemId));
      setSelectedId(itemId);
      setPage(Math.floor(position / pageSize));
      setOperation(null);
    }).catch((reason: unknown) => {
      if (!active) return;
      setError(shortError(reason));
      setWorkspace(null);
      setOperation(null);
    });
    return () => { active = false; };
  }, [manifestId]);

  useLayoutEffect(() => () => imagePrefetch.clear(), [imagePrefetch, manifestId]);

  useLayoutEffect(() => {
    setImageFailed(false);
    setDetail(null);
    setImageUrl("");
    if (!manifestId || !selectedId) {
      setImageLoading(false);
      imagePrefetch.clear();
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    let objectUrl = "";
    setImageLoading(true);
    setReviewComment("");

    function dispose() {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      objectUrl = "";
      if (replacementImageUrl.current) URL.revokeObjectURL(replacementImageUrl.current);
      replacementImageUrl.current = "";
    }

    async function readImage() {
      const image = await loadVersionedImageUrl(manifestId, selectedId, signal);
      if (signal.aborted) {
        URL.revokeObjectURL(image.url);
        signal.throwIfAborted();
      }
      objectUrl = image.url;
      const decoded = new Image();
      decoded.src = image.url;
      try { await decoded.decode?.(); }
      catch { throw new Error("無法顯示影像，請檢查圖檔後重試。"); }
      return image;
    }

    // Start a cold read alongside the detail. A warm URL stays in the cache
    // until a fresh detail authorizes its transfer to this editing session.
    imagePrefetch.retainSelection(manifestId, selectedId);
    const cold = imagePrefetch.hasReady(manifestId, selectedId) ? null
      : readImage().then((image) => ({ image }), (reason: unknown) => ({ reason }));
    void api.detail(manifestId, selectedId, signal).then(async (value) => {
      if (signal.aborted) return;
      if (value.item.item_id !== selectedId) throw new Error("影像與標注項目不符，請重新載入。");
      setDetail(value);
      setClassification(value.item.classification ?? "");
      setReviewComment(reviewDrafts.current.get(`${manifestId}:${selectedId}`) ?? value.item.review_comment ?? "");
      const cached = !cold && imagePrefetch.take(manifestId, selectedId, value.image_revision);
      if (cached) objectUrl = cached;
      else {
        const result = cold ? await cold : { image: await readImage() };
        if (signal.aborted) return;
        if ("reason" in result) throw result.reason;
        if (result.image.imageRevision && result.image.imageRevision !== value.image_revision) {
          throw new Error("讀取期間影像已變更，請重新載入。");
        }
      }
      setImageLoading(false);
      setImageUrl(objectUrl);
    }).catch((reason: unknown) => {
      if (signal.aborted) return;
      dispose();
      imagePrefetch.clear();
      setImageLoading(false);
      setImageFailed(true);
      setError((current) => current || shortError(reason));
    });
    return dispose;
  }, [manifestId, selectedId, imageReload, imagePrefetch]);

  useEffect(() => {
    if (!manifestId) return;
    let active = true;
    setReviewConfirmed(preferences.getItem(reviewKey(manifestId)) === "true");
    setExportResult(null);
    setAllowPartial(false);
    checkedExportRevision.current = "";
    setExportHistory([]);
    api.exports(manifestId).then(({ exports }) => {
      if (active) setExportHistory(exports);
    }).catch(() => {});
    return () => { active = false; };
  }, [manifestId]);

  useEffect(() => {
    setExportScope(null);
    setExportScopeError("");
    if (stage !== "export" || !manifestId || !exportFormats.length) return;
    let active = true;
    api.exportPreview(manifestId, exportFormats, exportPolicy, exportApprovedOnly).then((scope) => {
      if (!active) return;
      if (checkedExportRevision.current && checkedExportRevision.current !== scope.revision) {
        setAllowPartial(false);
        checkedExportRevision.current = "";
      }
      setExportScope(scope);
    }).catch((reason: unknown) => {
      if (active) setExportScopeError(shortError(reason));
    });
    return () => { active = false; };
  }, [stage, manifestId, exportFormats, exportPolicy, exportApprovedOnly, exportScopeRefresh]);

  useEffect(() => {
    if (stage !== "data" || panel !== "labels" || !manifestId) return;
    api.labels(manifestId).then(setLabelAnalysis).catch((reason: unknown) => setError(shortError(reason)));
  }, [manifestId, panel, stage]);

  useEffect(() => {
    if (stage !== "data" || panel !== "source" || sourceMode !== "local") return;
    let active = true;
    api.pendingLvHandoffs().then(({ handoffs }) => {
      if (active) setPendingLvHandoffs(handoffs ?? []);
    }).catch(() => {
      if (active) setPendingLvHandoffs([]);
    });
    return () => { active = false; };
  }, [stage, panel, sourceMode]);

  function selectLvHandoff(id: string) {
    setLvHandoffId(id);
    setFolderPath("");
    setFolderWarning("");
    setRecursive(false);
  }

  useEffect(() => {
    const latest = pendingLvHandoffs[0];
    if (stage !== "data" || panel !== "source" || sourceMode !== "local" || !latest ||
        offeredLvHandoff.current === latest.id) return;
    offeredLvHandoff.current = latest.id;
    if (sourceFolder || lvHandoffId || folderWarning) return;
    selectLvHandoff(latest.id);
  }, [stage, panel, sourceMode, pendingLvHandoffs, sourceFolder, lvHandoffId, folderWarning]);

  useLayoutEffect(() => {
    document.scrollingElement?.scrollTo?.(0, stage === "analysis" ? analysisScrollTop.current : 0);
  }, [stage, manifestId]);

  useLayoutEffect(() => {
    backgroundRefreshScope.current = { manifestId, selectedId, blocked: stage !== "workspace" || busy || dirty || imageLoading };
  }, [stage, manifestId, selectedId, busy, dirty, imageLoading]);

  useEffect(() => {
    let active = true;
    if (!manifestId) return () => { active = false; };
    setConfidenceState({ manifestId, value: DEFAULT_CONFIDENCE, ready: false });
    // A pending write for this or another workspace finishes before reading,
    // so quickly switching away and back cannot restore an older value.
    void confidenceWrites.current.then(() => api.confidencePreferences(manifestId)).then((value) => {
      if (active) setConfidenceState({ manifestId, value, ready: true });
    }).catch((reason: unknown) => {
      if (active) setError(`無法讀取物件分數篩選設定：${shortError(reason)}`);
    });
    return () => { active = false; };
  }, [manifestId]);

  function updateConfidence(patch: Partial<ConfidenceOptions>) {
    if (!confidenceReady || sample) return;
    const value = { ...confidenceSettings, ...patch };
    setConfidenceState({ manifestId, value, ready: true });
    setPage(0);
    // Serialize writes to prevent a slow older request from overwriting the
    // latest value, even if the user rapidly changes workspaces.
    confidenceWrites.current = confidenceWrites.current.then(async () => {
      await api.saveConfidencePreferences(manifestId, value);
    }).catch((reason: unknown) => {
      setError(`無法保存物件分數篩選設定：${shortError(reason)}`);
    });
  }

  const allItems = workspace?.items ?? NO_ITEMS;
  const reviewLabels = useMemo(() => stage === "review" || stage === "workspace"
    ? [...new Set([...(workspace?.labels ?? []), ...allItems.flatMap((item) => item.labels ?? [])])].sort()
    : [], [allItems, stage, workspace?.labels]);
  const availableClasses = useMemo(() => [...new Set([
    ...(workspace?.classification_labels ?? []), ...allItems.flatMap((item) => item.classification ? [item.classification] : []),
  ])], [allItems, workspace?.classification_labels]);
  const selectedLvHandoff = pendingLvHandoffs.find((handoff) => handoff.id === lvHandoffId);
  const sourcePickerAvailable = directoryPicker.available && (folderAccess !== "grant" || isNativeAppHost());
  const sourceLocked = folderAccess === "checking" || folderAccess === "failed";
  const sourcePending = sourceLocked || directoryPicker.pending;
  const sourcePlaceholder = folderAccess === "checking" ? "正在確認資料夾權限…"
    : folderAccess === "failed" ? "無法確認資料夾權限"
    : folderAccess === "grant" ? "尚未選擇影像資料夾" : "輸入本機影像資料夾路徑";
  const localDirectory = selectedLvHandoff ? { lv_handoff_id: selectedLvHandoff.id }
    : localFolderParams(sourceFolder, folderAccess);
  const localSource = !sourcePending && localDirectory && imageExtensions.length
    ? { ...localDirectory, recursive, extensions: imageExtensions } : null;
  const localSourceKey = JSON.stringify(localSource);
  const sourcePreview = localSourcePreview?.key === localSourceKey ? localSourcePreview.result : null;
  const analysisSlice = analysisScope?.ids ?? null;
  const analysis = useMemo(() => analysisVisited
    ? analyzeDataset(allItems, analysisFilters, analysisSlice ?? undefined)
    : null, [allItems, analysisFilters, analysisSlice, analysisVisited]);
  const scopeChips = describeAnalysisFilters(analysisFilters);
  const scopedItems = useMemo(
    () => analysisSlice ? allItems.filter((item) => analysisSlice.has(item.item_id)) : allItems,
    [allItems, analysisSlice],
  );
  const baseFilteredItems = useMemo(
    () => filterItems(scopedItems, search, statusFilter, classificationFilter, "all", labelFilter, reviewObjectFilter),
    [scopedItems, search, statusFilter, classificationFilter, labelFilter, reviewObjectFilter],
  );
  // Rank the scored images remaining after the other queue filters, before
  // pagination, so the lowest fraction covers the entire current scope.
  const confidenceResults = useMemo(
    () => filterConfidenceItems(baseFilteredItems, confidenceSettings, labelFilter),
    [baseFilteredItems, confidenceSettings, labelFilter],
  );
  const sampleMatches=useMemo(()=>new Map(sample?.matches.map(m=>[m.item_id,m])),[sample]);
  const rankedItems=useCallback((result:SampleResult)=>{
    const available=new Map(baseFilteredItems.map(item=>[item.item_id,item]));
    return result.matches.flatMap(match=>available.get(match.item_id) ?? []);
  },[baseFilteredItems]);
  const filteredItems=useMemo(()=>sample ? rankedItems(sample) :
    stage === "workspace" ? confidenceResults.items : baseFilteredItems,
    [sample,rankedItems,stage,confidenceResults,baseFilteredItems]);
  const pageSize = stage === "review" && reviewGallery ? REVIEW_GALLERY_PAGE_SIZE : ITEM_PAGE_SIZE;
  const pageCount = Math.max(1, Math.ceil(filteredItems.length / pageSize));
  const listPage = Math.min(page, pageCount - 1);
  const visibleItems = filteredItems.slice(listPage * pageSize, (listPage + 1) * pageSize);
  const mergeSources = mergeFrom.filter((label) => label !== mergeTo);
  const mergeSourceFiles = mergeSources.reduce((total, label) => total + (labelAnalysis?.label_map[label] ?? 0), 0);
  const mergeSourceShapes = mergeSources.reduce((total, label) => total + (labelAnalysis?.label_counts[label] ?? 0), 0);
  const mergeSourceClassifications = mergeSources.reduce((total, label) => total + (labelAnalysis?.classification_counts[label] ?? 0), 0);
  const canMergeLabels = mergeSources.length > 0 && Boolean(mergeTo) && !mergeFrom.includes(mergeTo);
  const mergeTargetImages = mergeTo ? labelAnalysis?.label_map[mergeTo] ?? 0 : 0;
  const mergeTargetShapes = mergeTo ? labelAnalysis?.label_counts[mergeTo] ?? 0 : 0;
  const mergeTargetClassifications = mergeTo ? labelAnalysis?.classification_counts[mergeTo] ?? 0 : 0;
  const currentManifest = manifests.find((item) => item.manifest_id === manifestId);
  const linkedIwiscTask = workspace?.iwisc_task ?? null;
  const linkedTaskCompleted = linkedIwiscTask?.ant_active === 2;
  const annotationReadOnly = workspace?.folder_access === "renew" || linkedTaskCompleted || Boolean(detail?.annotation_read_only_reason);
  // A saved display recipe can outlive the host grant. Keep its draft mounted
  // while waiting, so renewing access resumes the canvas without another click.
  const previewPaused = workspace?.manifest_id !== manifestId ? "正在確認影像資料夾權限…"
    : workspace.folder_access === "renew" ? "請重新授權原影像資料夾，授權後會自動恢復強化預覽。"
    : workspace.folder_access === "resend" ? "請從 VisualLatent 重新送出這批影像，才能恢復強化預覽。"
    : undefined;
  const iwiscFinalLabel = iwiscFinalClass.taskId === linkedIwiscTask?.task_id
    ? iwiscFinalClass.label : linkedIwiscTask?.new_classification ?? "";
  const currentItem = scopedItems.find((item) => item.item_id === selectedId) ?? null;
  const selectedDetailReady = detail?.item.item_id === selectedId && Boolean(imageUrl);
  const segmentationReason = useMemo(() => {
    if (!selectedDetailReady || !detail) return "請先載入目前影像。";
    if (annotationReadOnly) return detail.annotation_read_only_reason || "唯讀影像無法交接。";
    if (!detail.revision) return "無法確認標注版本，請重新載入影像。";
    if (canvasHandoffBlock) return canvasHandoffBlock;
    const { item, annotation } = detail;
    if (canvasShapeIds.length !== annotation.shapes.length) return "物件清單已變更，請重新選取。";
    if (!shapeSelection) return "";
    if (shapeSelection.ids.size > 1) return "已選取多個物件，請只選一個物件再送到 Segmentation。";
    if (!shapeSelection.canHandoff || !shapeSelection.ids.has(shapeSelection.id)) return "選取的物件無法交接，請重新選取。";
    const size = { width: item.width ?? annotation.imageWidth ?? 0, height: item.height ?? annotation.imageHeight ?? 0 };
    const supported = canvasShapeIds.some((id, slot) =>
      id === shapeSelection.id && kindOf(annotation.shapes[slot], size) !== "protected");
    return supported ? "" : "選取的物件已失效或不支援，請重新選取。";
  }, [selectedDetailReady, detail, annotationReadOnly, canvasHandoffBlock, canvasShapeIds, shapeSelection]);
  const canvasSnapshot = { itemId: selectedId, detail, selection: shapeSelection, shapeIds: canvasShapeIds, segmentationReason };
  const canvasSelection = useRef(canvasSnapshot);
  useLayoutEffect(() => { canvasSelection.current = canvasSnapshot; });

  useLayoutEffect(() => {
    if (stage !== "workspace" || !confidenceReady || !manifestId || !selectedId) {
      imagePrefetch.clear();
    } else if (selectedDetailReady) {
      void imagePrefetch.update(manifestId, filteredItems, selectedId);
    } else if (!filteredItems.some((item) => item.item_id === selectedId)) {
      imagePrefetch.clear();
    }
  }, [stage, confidenceReady, manifestId, selectedId, selectedDetailReady, imagePrefetch, filteredItems]);
  useEffect(() => {
    if (!selectedDetailReady || stage !== "workspace" || !manifestId || !selectedId) return;
    position.remember({
      manifest_id: manifestId, item_id: selectedId,
      label: activeClassByManifest.current.get(manifestId) ?? "",
      ...(position.currentView(manifestId, selectedId) ?? { zoom: 1, x: 0.5, y: 0.5 }),
    }, true);
    if (returnedObject.current?.item === selectedId && returnedObject.current.manifest === manifestId) {
      returnedObject.current = null;
    }
  }, [selectedDetailReady, stage, manifestId, selectedId, canvasRevision]);

  const classSourceLabels = selectedDetailReady ? detail?.item.class_source_labels : undefined;
  const canvasFolder = currentItem ? currentItem.relative_folder ?? "" : null;
  const sourceLabels = useMemo(() => {
    if (workspace?.labels.length) return workspace.labels;
    if (classSourceLabels?.length) return classSourceLabels;
    if (canvasFolder === null) return [];
    const siblings = allItems.filter((item) => (item.relative_folder ?? "") === canvasFolder);
    siblings.sort((left, right) => left.name.localeCompare(right.name));
    const labels = siblings.flatMap((item) => item.shapes?.map((shape) => shape.label) ?? item.labels ?? []);
    return [...new Set(labels.filter((label) => typeof label === "string" && label.trim()))];
  }, [allItems, canvasFolder, classSourceLabels, workspace?.labels]);
  const canvasLabels = useMemo(() => {
    // LV resolves class IDs by index in its own palette, including on a reopened batch.
    if (workspace?.lv_handoff_id) return classSourceLabels?.length ? classSourceLabels : sourceLabels;
    return [...new Set([...sourceLabels, ...projects.labels, ...viewerLabels])];
  }, [workspace?.lv_handoff_id, classSourceLabels, sourceLabels, projects.labels, viewerLabels]);
  const imageCount = workspace?.total ?? currentManifest?.item_count ?? 0;
  const approvedCount = allItems.filter((item) => item.review_status === "approved").length;
  const approvedInScope = analysisSlice ? scopedItems.filter((item) => item.review_status === "approved").length : approvedCount;
  const rejectedInScope = scopedItems.filter((item) => item.review_status === "rejected").length;
  const pendingInScope = scopedItems.length - approvedInScope - rejectedInScope;
  const reviewReady = selectedDetailReady && !linkedTaskCompleted && !dirty;
  const workState = selectedDetailReady ? detail?.item.work_state : undefined;
  const workBlocked = stage !== "workspace" || !reviewReady || !detail?.work_revision || !workState ||
    busy || annotationReadOnly || segmentationActive || !!canvasHandoffBlock || !!saveConflict;
  const canVerify = workState === "labeled" || workState === "negative";
  const galleryDetail = reviewGalleryTarget?.manifestId === manifestId && reviewGalleryTarget?.itemId === selectedId
    ? (selectedDetailReady ? detail?.item : currentItem) : null;
  const reviewDraftKey = `${manifestId}:${selectedId}`;
  const selectedQueueIndex = filteredItems.findIndex((item) => item.item_id === selectedId);
  const selectedItemIndex = scopedItems.findIndex((item) => item.item_id === selectedId);
  const queueIds = new Set(filteredItems.map((item) => item.item_id));
  function applySample(result?:SampleResult, startAtFirst=false){
    if(stage!=="workspace") return;
    setSampleState(result?{manifest:manifestId,result}:undefined);
    const list=result?rankedItems(result):confidenceResults.items;
    const index=startAtFirst ? -1 : list.findIndex(item=>item.item_id===selectedId);
    setPage(Math.floor(Math.max(0,index)/pageSize));
    if(result && index<0 && list.length && list[0].item_id!==selectedId && !baseCloseReason && !busy && !saveConflict &&
       !canvasHandoffBlock && !linkedTaskCompleted && selectedDetailReady){
      selectItem(list[0].item_id,0);
    }
  }
  const previousItem = selectedQueueIndex >= 0
    ? filteredItems[selectedQueueIndex - 1]
    : stage === "workspace" && (sample || confidenceSettings.sortLowest)
      ? filteredItems.at(-1)
      : scopedItems.slice(0, Math.max(0, selectedItemIndex)).reverse().find((item) => queueIds.has(item.item_id));
  const nextItem = selectedQueueIndex >= 0
    ? filteredItems[selectedQueueIndex + 1]
    : stage === "workspace" && (sample || confidenceSettings.sortLowest)
      ? filteredItems[0]
      : scopedItems.slice(selectedItemIndex + 1).find((item) => queueIds.has(item.item_id));
  const duplicateHandoff = workspace?.handoff_context?.kind === "duplicate_pair_review"
    ? workspace.handoff_context
    : null;
  const currentModelOverlay = modelOverlay?.manifestId === manifestId && modelOverlay.itemId === selectedId ? modelOverlay : undefined;
  const constrainedQueue = !!sample || confidenceSettings.mode !== "all" || confidenceSettings.sortLowest ||
    classificationFilter !== "all" || labelFilter !== "all";
  const metrics = useWorkMetrics(manifestId, stage === "workspace" && !!imageUrl, workspace?.total ?? 0, workspace?.annotated ?? 0);
  const pendingAnnotations = stage === "workspace" ? (constrainedQueue ? filteredItems : scopedItems).filter((item) => !item.has_annotation &&
    !(dirty && item.item_id === selectedId && detail?.annotation.shapes.length)) : [];

  useEffect(() => {
    if (stage !== "workspace" && stage !== "review") return;
    const list = itemSidebar.current?.querySelector<HTMLElement>(".item-list");
    const selected = list?.querySelector<HTMLElement>('.item-row[aria-current="true"]');
    if (!list || !selected) return;
    const viewport = list.getBoundingClientRect();
    const row = selected.getBoundingClientRect();
    if (row.top < viewport.top) list.scrollTop -= viewport.top - row.top;
    if (row.bottom > viewport.bottom) list.scrollTop += row.bottom - viewport.bottom;
  }, [stage, selectedId, listPage, queueOpen, itemSidebar]);

  useEffect(() => {
    if (stage !== "workspace" || !notice) return;
    const dismiss = window.setTimeout(() => setNotice((current) => current === notice ? "" : current), 4500);
    return () => window.clearTimeout(dismiss);
  }, [stage, notice]);

  useEffect(() => {
    if (stage !== "review" || reviewGallery) return;
    const reviewShortcut = (event: KeyboardEvent) => {
      if (!reviewReady || busy || event.defaultPrevented || event.isComposing || event.repeat
        || event.ctrlKey || event.metaKey || event.altKey || !event.shiftKey) return;
      const target = event.target;
      if (target instanceof HTMLElement && (
        target.isContentEditable || target.closest("input, textarea, select, [role='textbox'], dialog[open]")
      )) return;
      const key = event.key.toLowerCase();
      if (key !== "a" && key !== "r") return;
      event.preventDefault();
      void updateReview(key === "a" ? "approved" : "rejected");
    };
    window.addEventListener("keydown", reviewShortcut);
    return () => window.removeEventListener("keydown", reviewShortcut);
  });

  useEffect(() => {
    if (stage !== "workspace" && stage !== "review") return;
    const annotationShortcut = (event: KeyboardEvent) => {
      if(lab)return;
      const drawer = stage === "workspace" && compact && !canvasFocus &&
        (queueOpen || (inspectorOpen && panels.inspector.current?.contains(document.activeElement)));
      const selection = canvasSelection.current;
      dispatchWorkbenchCommand(event, {
        shortcuts,
        workDecisions: stage === "workspace", drawer, gesture: gestureActive, selected: selection?.itemId === selectedId && Boolean(selection.selection),
      }, (command) => {
        if (command === "closeDrawer") {
          showPanel(queueOpen ? "queue" : "inspector", false);
          (queueOpen ? panels.queueToggle : panels.inspectorToggle).current?.focus();
          return;
        }
        if (command === "findImage" && searchInput.current) {
          if (queueOpen) focusImageSearch();
          else {
            pendingSearchFocus.current = true;
            setCanvasFocus(false);
            showPanel("queue", true);
          }
          return;
        }
        if (command === "save") {
          if ((dirty || assignedLvHandoff || viewer) && !busy && !linkedTaskCompleted && !annotationReadOnly) saveFromEditor();
          return;
        }
        if (command === "saveAndAdvance") {
          if ((compact && drawer) || event.repeat) return false;
          saveAndAdvance();
          return;
        }
        if (command === "verifyAndAdvance") {
          void decideWork("verify", true);
          return;
        }
        if (stage !== "workspace" || busy || linkedTaskCompleted || !selectedId) return false;
        const inCanvas = event.target instanceof HTMLCanvasElement;
        const inQueue = event.target instanceof Node && itemSidebar.current?.contains(event.target);
        switch (command) {
          case "nextPending": {
            const following = selectedQueueIndex >= 0 ? filteredItems.slice(selectedQueueIndex + 1)
              : sample ? filteredItems : scopedItems.slice(selectedItemIndex + 1).filter((item) => queueIds.has(item.item_id));
            const pending = following.find((item) => !item.has_annotation);
            if (pending) chooseItem(pending.item_id, "canvas");
            else setNotice("目前篩選沒有下一張待標注影像");
            return;
          }
          case "classify": {
            const label = workspace?.classification_labels[workbenchDigit(event) - 1];
            if (label && selectedDetailReady) void saveClassification(label, inCanvas);
            return;
          }
          case "externalTool":
            void launchTool();
            return;
          case "nextImage": case "previousImage": case "nextInQueue": case "previousInQueue": {
            const wrap = command === "nextInQueue" || command === "previousInQueue";
            const forward = command === "nextImage" || command === "nextInQueue";
            const item = forward ? nextItem ?? (wrap ? filteredItems[0] : undefined)
              : previousItem ?? (wrap ? filteredItems.at(-1) : undefined);
            if (item) chooseItem(item.item_id, wrap && inQueue ? "queue" : "canvas");
            return;
          }
          default: return false;
        }
      });
    };
    window.addEventListener("keydown", annotationShortcut);
    return () => window.removeEventListener("keydown", annotationShortcut);
  });

  async function refreshWorkspace(id = manifestId, resetCanvas = true) {
    if (!id) return;
    imagePrefetch.clear();
    setOperation("reading");
    try {
      const value = await api.workspace(id, {});
      setWorkspace(value);
      setManifests((previous) => previous.map((item) => item.manifest_id === id ? { ...item, name: value.manifest_name, item_count: value.total } : item));
      if (id === manifestId && selectedId && value.items.some((item) => item.item_id === selectedId)) {
        const refreshed = await api.detail(id, selectedId);
        if (!imageUrl || refreshed.image_revision !== detail?.image_revision) {
          setImageReload((current) => current + 1);
          return;
        }
        setDetail(refreshed);
        setClassification(refreshed.item.classification ?? "");
        setReviewComment(reviewDrafts.current.get(`${id}:${selectedId}`) ?? refreshed.item.review_comment ?? "");
        setDirty(false);
        if (resetCanvas) setCanvasRevision((current) => current + 1);
      }
    } catch (reason) {
      setError(shortError(reason));
    } finally {
      setOperation(null);
    }
  }

  async function refreshExternalAnnotations() {
    const scope = backgroundRefreshScope.current;
    if (scope.blocked || !scope.manifestId || backgroundRefreshInFlight.current) return;
    backgroundRefreshInFlight.current = true;
    const isCurrent = () => backgroundRefreshScope.current === scope;
    try {
      const value = await api.workspace(scope.manifestId, {});
      if (!isCurrent()) return;
      const before = workspace?.items.find((item) => item.item_id === scope.selectedId);
      const after = value.items.find((item) => item.item_id === scope.selectedId);
      const shapesChanged = JSON.stringify(before?.shapes) !== JSON.stringify(after?.shapes);
      const selectedChanged = shapesChanged || before?.classification !== after?.classification ||
        before?.review_status !== after?.review_status || before?.review_comment !== after?.review_comment;
      const refreshed = selectedChanged && after ? await api.detail(scope.manifestId, scope.selectedId) : null;
      if (!isCurrent()) return;
      if (JSON.stringify(workspace) !== JSON.stringify(value)) {
        imagePrefetch.clear();
        setWorkspace(value);
        setManifests((previous) => previous.map((item) => item.manifest_id === scope.manifestId ? { ...item, item_count: value.total } : item));
        markReviewConfirmed(false);
      }
      if (refreshed) {
        if (!imageUrl || refreshed.image_revision !== detail?.image_revision) {
          setImageReload((current) => current + 1);
          return;
        }
        setDetail(refreshed);
        setClassification(refreshed.item.classification ?? "");
        setReviewComment(reviewDrafts.current.get(`${scope.manifestId}:${scope.selectedId}`) ?? refreshed.item.review_comment ?? "");
        if (shapesChanged) setCanvasRevision((current) => current + 1);
      }
    } finally {
      backgroundRefreshInFlight.current = false;
    }
  }

  async function reloadConflict(comparedRevision: string) {
    const session = annotationSession.current;
    const edit = annotationEditRevision.current;
    imagePrefetch.clear();
    const { url, imageRevision } = await loadVersionedImageUrl(manifestId, selectedId);
    try {
      const image = new Image();
      image.src = url;
      if (image.decode) {
        try { await image.decode(); }
        catch { throw new Error("無法顯示外部影像，請先檢查圖檔。"); }
      }
      const refreshed = await api.workspace(manifestId, {});
      const latest = await api.detail(manifestId, selectedId);
      if (session !== annotationSession.current || edit !== annotationEditRevision.current) {
        throw new Error("目前草稿已變更，請重新比對。");
      }
      if ((imageRevision && imageRevision !== latest.image_revision) || !comparedRevision || latest.revision !== comparedRevision || latest.item.item_id !== selectedId ||
        refreshed.manifest_id !== manifestId || !refreshed.items.some((item) => item.item_id === selectedId)) {
        throw new Error("外部檔案再次變更，請重新比對後再決定。");
      }
      if (latest.annotation_read_only_reason) throw new Error(latest.annotation_read_only_reason);
      if (replacementImageUrl.current) URL.revokeObjectURL(replacementImageUrl.current);
      replacementImageUrl.current = url;
      setImageUrl(url);
      setWorkspace(refreshed);
      setDetail(latest);
      setClassification(latest.item.classification ?? "");
      setReviewComment(reviewDrafts.current.get(`${manifestId}:${selectedId}`) ?? latest.item.review_comment ?? "");
      setCanvasRevision((current) => current + 1);
      setThumbnailRevision((current) => current + 1);
      setModelOverlay(null);
      setDirty(false);
      setSaveConflict(null);
      setError("");
      setNotice("已重新載入外部檔案");
      markReviewConfirmed(false);
    } finally {
      if (replacementImageUrl.current !== url) URL.revokeObjectURL(url);
    }
  }

  async function persistCurrentAnnotation({ showNotice = true, onSaved }: {
    showNotice?: boolean; onSaved?: (revision: string) => void;
  } = {}) {
    if (!dirty) return true;
    if (saveConflict) {
      setSaveConflict("comparing");
      return false;
    }
    if (!manifestId || !detail || detail.item.item_id !== selectedId || annotationReadOnly) {
      throw new Error("目前影像無法保存");
    }
    const session = annotationSession.current;
    const editRevision = annotationEditRevision.current;
    const { annotation, revision } = detail;
    let saved;
    try {
      saved = await api.saveAnnotation(manifestId, selectedId, annotation, revision);
      if (!saved.saved) throw new Error("本機服務未確認保存成功");
    } catch (reason) {
      if (annotationSession.current !== session) return false;
      // Navigation and external tools also save. Don't let their failures trigger an automatic retry.
      autoSaveFailedRevision.current = editRevision;
      if (reason instanceof Error && "status" in reason && reason.status === 413) {
        setNotice("");
        throw new Error("標注資料超過 10 MiB 上限，已保留草稿。請復原部分修改或減少物件後再保存。");
      }
      if (reason instanceof Error && "status" in reason && reason.status === 409) {
        setNotice("");
        setSaveConflict("pending");
        return false;
      }
      throw reason;
    }
    if (annotationSession.current !== session) return false;
    metrics.record(selectedId);

    // Keep the filtered queue in sync without rescanning every image on each save.
    const itemUpdate = {
      ...(saved.work_state && { work_state: saved.work_state, work_reason: saved.work_reason }),
      has_annotation: saved.shape_count > 0 || Boolean(saved.review_negative),
      has_bbox: annotation.shapes.some((shape) => shape.shape_type === "rectangle"),
      shape_count: saved.shape_count,
      shapes: annotation.shapes,
      annotation_file_state: saved.shape_count > 0 ? "present" as const : "empty" as const,
      annotation_modified_at: new Date().toISOString(),
      labels: [...new Set(annotation.shapes.map((shape) => shape.label).filter(Boolean))],
      max_conf: annotation.shapes.reduce((max, shape) => Math.max(max, Number(shape.score) || 0), 0),
      ...(saved.review_status && {
        review_status: saved.review_status,
        review_negative: Boolean(saved.review_negative),
        review_comment: saved.review_comment,
        reviewer: saved.reviewer,
        reviewed_at: saved.reviewed_at,
      }),
    };
    setDetail((current) => current?.item.item_id === selectedId && current.revision === revision
      ? { ...current, revision: saved.revision, work_revision: saved.work_revision, item: { ...current.item, ...itemUpdate } } : current);
    setWorkspace((current) => {
      if (current?.manifest_id !== manifestId) return current;
      const items = current.items.map((item) => item.item_id === selectedId ? { ...item, ...itemUpdate } : item);
      const annotated = items.filter((item) => item.has_annotation).length;
      return { ...current, items, annotated, pending: Math.max(0, current.total - annotated) };
    });
    markReviewConfirmed(false);
    const savedLatestEdit = annotationEditRevision.current === editRevision;
    setDirty(!savedLatestEdit);
    if (savedLatestEdit) autoSaveFailedRevision.current = -1;
    if (savedLatestEdit) onSaved?.(saved.revision);
    if (showNotice && savedLatestEdit) setNotice("標注已保存");
    return savedLatestEdit;
  }

  async function saveInPlace(automatic: boolean) {
    // Debounced saves must not interrupt editing. Explicit save can also retry
    // delivery after the annotation was already persisted.
    const destination = !automatic && stage === "workspace" && selectedDetailReady ? assignedLvHandoff : null;
    if ((!dirty && !destination) || busy || annotationSaveInFlight.current) return;
    const session = annotationSession.current;
    annotationSaveInFlight.current = true;
    setSavingInPlace(true);
    setError("");
    try {
      const saved = await persistCurrentAnnotation({ showNotice: !automatic });
      if (saved && destination && annotationSession.current === session) {
        try {
          await returnToLv(destination, manifestId);
        } catch (reason) {
          if (annotationSession.current === session) {
            setError(`標注已保存，LV 尚未讀回。請重試返回 LV。 ${shortError(reason)}`);
          }
        }
        return;
      }
      const queued = advanceAfterSave.current;
      if (saved && queued && queued.item === selectedId && queued.next === nextItem?.item_id &&
          queued.revision === annotationEditRevision.current && annotationSession.current === session) {
        selectItem(queued.next, filteredItems.indexOf(nextItem), true);
      }
    } catch (reason) {
      if (annotationSession.current !== session) return;
      setError(`${automatic ? "自動保存失敗" : "保存標注失敗"}：${shortError(reason)}`);
    } finally {
      if (annotationSession.current === session) {
        advanceAfterSave.current = null;
        annotationSaveInFlight.current = false;
        setSavingInPlace(false);
      }
    }
  }

  async function afterSavingAnnotation(action: () => void, failure: string) {
    if (busy || annotationSaveInFlight.current) return;
    setError("");
    if (!dirty) {
      action();
      return;
    }
    const session = annotationSession.current;
    const edit = annotationEditRevision.current;
    annotationSaveInFlight.current = true;
    setOperation("writing");
    try {
      if (await persistCurrentAnnotation() && session === annotationSession.current && edit === annotationEditRevision.current) action();
    } catch (reason) {
      if (session === annotationSession.current) setError(`${failure}：${shortError(reason)}`);
    } finally {
      annotationSaveInFlight.current = false;
      setOperation(null);
    }
  }

  // SamInteraction captures one connection for its lifetime, even as the parent re-renders.
  function samConnection(): SamConnection | undefined {
    if (stage !== "workspace" || !detail || annotationReadOnly || !selectedDetailReady || segmentationActive) return;
    const session = annotationSession.current;
    const edit = annotationEditRevision.current;
    const target = shapeSelection?.id;
    const { width, height } = detail.item;
    let revision = detail.revision;
    let proposalId: string | undefined;
    let boxOnly = false;
    let sequence = 0;
    let controller = new AbortController();
    const requests = new Set<string>();
    const current = () => !controller.signal.aborted && session === annotationSession.current &&
      edit === annotationEditRevision.current && target === canvasSelection.current.selection?.id;
    const lvBatch = workspace?.manifest_id === manifestId && !!workspace.lv_handoff_id;
    async function checkSam() {
      const caps = await api.samCapabilities(manifestId, selectedId, controller.signal);
      if (lvBatch && current() && (caps.box || caps.points)) {
        setWorkspace(old => old?.manifest_id === manifestId && old.folder_access === "resend"
          ? { ...old, folder_access: "authorized" } : old);
      }
      return caps;
    }
    return {
      lvBatch,
      lvDetection: lvBatch && !!workspace?.lv_handoff_id?.startsWith("cleanlab_"),
      renewFolder: lvBatch ? checkSam : directoryPicker.available && folderAccess === "grant" ? async () => {
        if (!await renewFolder() || !current()) return;
        return api.samCapabilities(manifestId, selectedId, controller.signal);
      } : undefined,
      external: segmentationAvailable && !segmentationReason ? () => {
        if (current()) setFallbackRequest({ item: selectedId, id: target });
      } : undefined,
      confirmStart: () => !saveConflict && !annotationSaveInFlight.current &&
        (!dirty || window.confirm("使用 SAM 前須先保存目前的標註。要保存並繼續嗎？")),
      async prepare() {
        controller = new AbortController();
        if (dirty) {
          annotationSaveInFlight.current = true;
          setSavingInPlace(true);
          try {
            if (!await persistCurrentAnnotation({ onSaved: value => { revision = value; } }) || !current()) {
              throw new Error("請先檢查並保存目前的標註。");
            }
          } finally {
            annotationSaveInFlight.current = false;
            setSavingInPlace(false);
          }
        }
        return checkSam();
      },
      async predict(input) {
        if (!current()) throw new Error("選取的物件已變更，請重新提示。");
        const number = ++sequence;
        const request_id = crypto.randomUUID();
        requests.add(request_id);
        // Re-encode from the full prompt after a failed request or a provider switch.
        const previous_id = boxOnly && (input.points.length || input.seed_shape_index !== undefined)
          ? undefined : proposalId;
        proposalId = undefined;
        const response = await api.samPropose(manifestId, selectedId, {
          ...input, request_id, revision, previous_id,
        }, controller.signal);
        if (!current() || number !== sequence || response.revision !== revision || response.request_id !== request_id) {
          throw new Error("提示已失效，請重試。");
        }
        const patch = response.mask_patch;
        if (!width || !height || ![patch.x, patch.y, patch.width, patch.height].every(Number.isSafeInteger) ||
            patch.x < 0 || patch.y < 0 || patch.width <= 0 || patch.height <= 0 || patch.x + patch.width > width ||
            patch.y + patch.height > height || patch.width * patch.height > 64 * 1024 * 1024) throw new Error("遮罩超出圖片範圍。");
        const raster = await displayMask(patch, "#1788ed");
        if (!current() || number !== sequence) throw new Error("候選已過期。");
        proposalId = response.proposal_id;
        boxOnly = response.provider === "mobilesam-provider";
        requests.clear();
        requests.add(request_id);
        return raster;
      },
      async validate() {
        if (!current()) return false;
        const latest = await api.detail(manifestId, selectedId, controller.signal);
        return current() && latest.item.item_id === selectedId && latest.revision === revision && !latest.annotation_read_only_reason;
      },
      cancel() {
        sequence++;
        controller.abort();
        for (const id of requests) void api.samCancel(manifestId, selectedId, id).catch(() => {});
        requests.clear();
      },
    };
  }

  const copyBlocked = busy || !selectedDetailReady || annotationReadOnly || !!canvasHandoffBlock || !!saveConflict;
  function copySelectedObjects() {
    if (copyBlocked || stage !== "workspace" || !detail || !shapeSelection?.ids.size) return;
    const canvas = editorColumn.current?.querySelector("canvas");
    const size = {
      width: canvas?.width || detail.item.width || detail.annotation.imageWidth || 0,
      height: canvas?.height || detail.item.height || detail.annotation.imageHeight || 0,
    };
    const result = copyVectors(manifestId, size, { annotation: detail.annotation, shapeIds: canvasShapeIds },
      shapeSelection.ids, lockedLabels);
    setVectorSnapshot(result.snapshot);
    setCopyError(result.reason);
    canvas?.focus({ preventScroll: true });
  }

  useEffect(() => {
    if (!fallbackRequest || gestureActive || canvasHandoffBlock) return;
    setFallbackRequest(undefined);
    if (selectedId === fallbackRequest.item && shapeSelection?.id === fallbackRequest.id && !segmentationReason)
      void sendToSegmentation();
    else setError(segmentationReason || "目前物件已變更，請重新選取。");
  }, [fallbackRequest, gestureActive, canvasHandoffBlock, selectedId, segmentationReason]);

  async function sendToSegmentation() {
    if (!segmentationAvailable || !detail || segmentationReason || busy
      || segmentationTask.current || segmentationWorking.current || annotationSaveInFlight.current) return;
    const session = annotationSession.current;
    const edit = annotationEditRevision.current;
    const requestedId = shapeSelection?.id ?? null;
    segmentationWorking.current = true;
    setOperation("handoff");
    setError("");
    setNotice("");
    try {
      let revision = detail.revision;
      if (!await persistCurrentAnnotation({ onSaved: (saved) => { revision = saved; } })) return;
      const current = canvasSelection.current;
      // A save can finish before the new revision has rendered. Only its input
      // or output version is valid, and the selected object must still be the same.
      if (session !== annotationSession.current || edit !== annotationEditRevision.current ||
          current.itemId !== selectedId || current.detail?.annotation !== detail.annotation ||
          (current.detail.revision !== detail.revision && current.detail.revision !== revision) ||
          current.segmentationReason || (current.selection?.id ?? null) !== requestedId) {
        throw new Error("影像或選取的物件已變更，請確認後重新送出。");
      }
      const selectedShapeIndex = requestedId === null ? null : current.shapeIds.indexOf(requestedId);
      if (selectedShapeIndex === -1) throw new Error("選取的物件已變更，請重新選取。");
      imagePrefetch.clear();
      const { task_id: taskId, annotation } = await api.prepareSegmentationHandoff(manifestId, selectedId, selectedShapeIndex, revision);
      const originalName = annotation.imagePath;
      if (!originalName || /[\\/]/.test(originalName)) throw new Error("無法辨識目前影像的檔名。");
      const image = await api.segmentationHandoffImage(manifestId, selectedId, taskId);
      const extension = image.type === "image/png" ? ".png" : image.type === "image/jpeg" ? ".jpg" : "";
      if (!extension || image.size > 32 * 1024 * 1024) throw new Error("Segmentation 可接收 32 MiB 以內的 PNG 或 JPEG。");
      const transferName = originalName.replace(/\.[^.]+$/, "") + extension;
      const task = { taskId, manifestId, itemId: selectedId, originalName, transferName };
      segmentationTask.current = { ...task, view: position.currentView(manifestId, selectedId),
        activeLabel: activeClassByManifest.current.get(manifestId) };
      setSegmentationActive(true);
      await openSegmentation(task, image, { ...annotation, imagePath: transferName });
    } catch (reason) {
      segmentationTask.current = null;
      setSegmentationActive(false);
      setError(shortError(reason));
    } finally {
      segmentationWorking.current = false;
      setOperation(null);
    }
  }

  async function applySegmentationResult({ taskId, label, annotation }: SegmentationResult) {
    const task = segmentationTask.current;
    if (!task || task.taskId !== taskId) throw new Error("找不到原來的標注交接。");
    if (annotation?.imagePath !== task.transferName || typeof label !== "string") throw new Error("回傳結果與原影像不符。");
    if (busy || dirty || annotationSaveInFlight.current || segmentationWorking.current) {
      throw new Error("請先保存 Annotation 目前的標注，再從 Segmentation 重試返回。");
    }
    segmentationWorking.current = true;
    setOperation("handoff");
    setError("");
    try {
      const saved = await api.applySegmentationHandoff(task.manifestId, task.itemId, taskId, {
        ...annotation, imagePath: task.originalName,
      }, label);
      if (!saved.saved) throw new Error("Annotation 未確認遮罩已保存。");
      returnedObject.current = typeof saved.first_shape_index === "number"
        ? { manifest: task.manifestId, item: task.itemId, index: saved.first_shape_index } : null;
      if (task.activeLabel) activeClassByManifest.current.set(task.manifestId, task.activeLabel);
      if (task.view) position.remember({manifest_id: task.manifestId, item_id: task.itemId,
        label: task.activeLabel ?? "", ...task.view}, true);
      resumeCanvasFor.current = { itemId: task.itemId, from: document.activeElement };
      setStage("workspace");
      if (task.manifestId === manifestId) {
        const [updatedWorkspace, updatedDetail] = await Promise.all([
          api.workspace(task.manifestId, {}), api.detail(task.manifestId, task.itemId),
        ]);
        imagePrefetch.clear();
        setWorkspace(updatedWorkspace);
        const project = projects.data.members[task.manifestId];
        if (project) void updateProject({action:"task",project,manifest:task.manifestId,item:task.itemId,
          image_version:updatedDetail.image_revision,origin:"Segmentation",note:"複查回傳的遮罩 · " + label.slice(0,255)})
          .catch(() => setError("已保存遮罩，但無法加入專案待辦。"));
        if (task.itemId === selectedId) {
          if (updatedDetail.image_revision !== detail?.image_revision) setImageReload((current) => current + 1);
          else setDetail(updatedDetail);
          setCanvasRevision((current) => current + 1);
        } else {
          clearFilters(false);
          selectItem(task.itemId, updatedWorkspace.items.findIndex((item) => item.item_id === task.itemId));
        }
        markReviewConfirmed(false);
      } else {
        preferences.removeItem(reviewKey(task.manifestId));
        activateManifest(task.manifestId);
        lastImageByManifest.current.set(task.manifestId, task.itemId);
      }
      segmentationTask.current = null;
      setSegmentationActive(false);
      setNotice(`「${saved.label}」遮罩已帶回並儲存。`);
    } finally {
      segmentationWorking.current = false;
      setOperation(null);
    }
  }

  async function completeLinkedIwiscTask(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!manifestId || !linkedIwiscTask || linkedTaskCompleted) return;
    setOperation("writing");
    setError("");
    try {
      if (!await persistCurrentAnnotation()) return;
      const result = await api.completeIwiscTask(manifestId, iwiscWorkerId, iwiscFinalLabel.trim());
      const refreshed = await api.workspace(manifestId, {});
      setWorkspace(refreshed);
      if (result.delivery.status === "unsupported") {
        setNotice("任務已在本機標記完成；外部結果回傳尚未支援，請用匯出功能保留結果副本。");
      } else if (result.delivery.error) {
        setNotice("任務已在本機標記完成，但外部結果回傳失敗；請聯繫管理員。");
      } else {
        setNotice("iWISC 任務已完成，外部系統已回應成功。");
      }
    } catch (reason) {
      setError(shortError(reason));
    } finally {
      setOperation(null);
    }
  }

  function selectItem(itemId: string, queueIndex: number, resumeCanvas = false) {
    setQualityFocus(undefined);
    resumeCanvasFor.current = resumeCanvas ? { itemId, from: document.activeElement } : null;
    lastImageByManifest.current.set(manifestId, itemId);
    setDetail(null);
    setImageUrl("");
    setSelectedId(itemId);
    setRegion(null);
    setAnalysisSelectedId(itemId);
    if (queueIndex >= 0) setPage(Math.floor(queueIndex / pageSize));
  }

  function jumpToCanvas() {
    if (compact) showPanel("queue", false);
    editorColumn.current?.scrollIntoView({ block: "start" });
    editorColumn.current?.querySelector("canvas")?.focus({ preventScroll: true });
  }

  function chooseItem(itemId: string, focus?: "canvas" | "queue") {
    const revealCanvas = focus === "canvas" && compact && queueOpen;
    if (revealCanvas && itemId === selectedId) jumpToCanvas();
    if (!itemId || itemId === selectedId || (analysisSlice && !analysisSlice.has(itemId))) return;
    void afterSavingAnnotation(() => {
      if (focus === "queue") resumeQueueFor.current = itemId;
      selectItem(itemId, filteredItems.findIndex((item) => item.item_id === itemId), focus === "canvas");
      if (revealCanvas) jumpToCanvas();
    }, "切換圖片前無法保存");
  }

  function activateManifest(nextId: string) {
    if (nextId === manifestId) return;
    if (selectedId) lastImageByManifest.current.set(manifestId, selectedId);
    setSampleState(undefined);
    setManifestId(nextId);
    setStudioMode("label");
    setRegion(null);
    setLockedLabels(new Set());
    setVectorSnapshot(null);
    setInspector("objects");
    setSelectedId("");
    setWorkspace(null);
    setDetail(null);
    setImageUrl("");
    setAnalysisFilters(EMPTY_ANALYSIS_FILTERS);
    setAnalysisScope(null);
    setAnalysisSelectedId("");
    analysisScrollTop.current = 0;
    clearFilters(false);
  }

  function chooseManifest(nextId: string, openWorkbench = false) {
    if (nextId === manifestId && !openWorkbench) return;
    void afterSavingAnnotation(() => {
      activateManifest(nextId);
      if (openWorkbench) setStage("workspace");
    }, "切換資料集前無法保存");
  }

  function handleSourceError(reason: unknown) {
    if (sourceMode === "local" && localSource && "folder_grant_id" in localSource
        && reason instanceof Error && "status" in reason && reason.status === 403) {
      setFolderPath("");
      setLocalSourcePreview(null);
      setFolderWarning("無法驗證資料夾授權，請重新選擇影像資料夾。");
      return;
    }
    setError(shortError(reason));
  }

  async function createDataset(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || dirty || (sourceMode === "local" && !localSource)) return;
    setOperation("writing");
    setError("");
    try {
      const selectedRemote = remoteDatasets.find((item) => item.dataset_id === remoteDatasetId);
      const params = sourceMode === "local"
        ? { mode: "local", ...localSource, manifest_name: selectedLvHandoff?.name ?? "" }
        : sourceMode === "remote"
          ? {
            mode: "remote",
            service_url: remoteServiceUrl,
            dataset_id: remoteDatasetId,
            dataset_name: selectedRemote?.name ?? "",
            overwrite: overwriteRemote,
          }
          : {
            mode: "iwisc",
            tenant_id: iwiscTenantId,
            ant_id: selectedIwiscAntId,
            user_id: iwiscUserId.trim(),
          };
      const created = await api.createDataset(params).catch(handleSourceError);
      if (!created) return;
      const result = await api.manifests();
      setManifests(result.manifests);
      activateManifest(created.manifest_id);
      setStage("workspace");
      setNotice(sourceMode === "iwisc"
        ? `任務 ${created.iwisc_ant_id || selectedIwiscAntId} 已載入，共 ${created.item_count} 張圖片`
        : sourceMode === "local"
          ? `資料夾已開啟，共 ${created.item_count} 張圖片`
          : `資料集已載入，共 ${created.item_count} 張圖片`);
      setFolderPath("");
      setLvHandoffId("");
      setFolderWarning("");
      setSelectedIwiscAntId("");
    } catch (reason) {
      setError(shortError(reason));
    } finally {
      setOperation(null);
    }
  }

  async function previewLocalFolder() {
    if (!localSource || busy) return;
    setOperation("reading");
    setError("");
    try {
      const result = await api.previewLocalSource(localSource);
      setLocalSourcePreview({ key: localSourceKey, result });
    } catch (reason) {
      setLocalSourcePreview(null);
      handleSourceError(reason);
    } finally {
      setOperation(null);
    }
  }

  async function loadRemoteDatasets() {
    setOperation("reading");
    setError("");
    try {
      const result = await api.remoteDatasets(remoteServiceUrl);
      setRemoteDatasets(result.datasets);
      setRemoteDatasetId(result.datasets[0]?.dataset_id ?? "");
      setNotice(result.datasets.length ? `已載入 ${result.datasets.length} 個遠端資料集` : "此 Service 目前沒有可用的資料集");
    } catch (reason) {
      setRemoteDatasets([]);
      setRemoteDatasetId("");
      setError(shortError(reason));
    } finally {
      setOperation(null);
    }
  }

  async function openImportedDataset(manifest: Pick<Manifest, "manifest_id"> & Partial<Pick<Manifest, "name">>, itemId?: string) {
    if (busy || dirty) return;
    setOperation("reading");
    setError("");
    try {
      const result = await api.manifests();
      setManifests(result.manifests);
      const name = manifest.name ?? result.manifests.find((entry) => entry.manifest_id === manifest.manifest_id)?.name;
      activateManifest(manifest.manifest_id);
      if (itemId) {
        if (manifest.manifest_id === manifestId) {
          setAnalysisScope(null);
          clearFilters(false);
          if (itemId !== selectedId) selectItem(itemId, allItems.findIndex((item) => item.item_id === itemId));
        } else {
          lastImageByManifest.current.set(manifest.manifest_id, itemId);
        }
      }
      setStage("workspace");
      if (name) setNotice(`已開啟「${name}」`);
    } catch (reason) {
      setError(shortError(reason));
    } finally {
      setOperation(null);
    }
  }

  async function loadIwiscTasks() {
    if (!iwiscTenantId) {
      setError("請先選擇或新增外部系統連線。");
      return;
    }
    if (!iwiscUserId.trim()) {
      setError("請先填入您的使用者 ID。");
      return;
    }
    setOperation("reading");
    setError("");
    setIwiscTasksLoaded(false);
    try {
      const result = await api.iwiscTasks(iwiscTenantId);
      setIwiscTasks(result.tasks);
      setSelectedIwiscAntId("");
      setIwiscTaskPage(0);
      setIwiscTasksLoaded(true);
      setNotice(result.tasks.length ? `已載入 ${result.tasks.length} 筆未完成任務` : "目前沒有可處理的外部任務");
    } catch (reason) {
      setIwiscTasks([]);
      setError(shortError(reason));
    } finally {
      setOperation(null);
    }
  }

  async function registerIwiscTenant() {
    setOperation("writing");
    setError("");
    try {
      const tenant = await api.registerIwiscTenant({
        system_name: newIwiscName,
        server_host_name: newIwiscUrl,
        target_format: newIwiscFormat,
        api_token: newIwiscToken,
        result_path: newIwiscResultPath,
        result_method: newIwiscResultMethod,
        ...(newIwiscResultPath.trim() && newIwiscResultTaskId === "platform_task_id" ? { result_task_id_field: newIwiscResultTaskId } : {}),
      });
      setIwiscTenants((current) => [...current.filter((item) => item.tenant_id !== tenant.tenant_id), tenant]);
      setIwiscTenantId(tenant.tenant_id);
      setIwiscTasks([]);
      setIwiscTasksLoaded(false);
      setNewIwiscName("");
      setNewIwiscUrl("");
      setNewIwiscToken("");
      setNewIwiscResultPath("");
      setNewIwiscResultMethod("POST");
      setNewIwiscResultTaskId("task_id");
      setNotice(`已新增外部系統連線：${tenant.system_name}`);
    } catch (reason) {
      setError(shortError(reason));
    } finally {
      setOperation(null);
    }
  }

  async function saveSettings() {
    if (!manifestId) return;
    setOperation("writing");
    try {
      const value = await api.workspace(manifestId, {
        labels: lines(labelsText),
        classification_labels: lines(classificationLabelsText),
        annotation_tool: tool,
      });
      setWorkspace(value);
      setNotice("工作區設定已保存");
    } catch (reason) {
      setError(shortError(reason));
    } finally {
      setOperation(null);
    }
  }

  async function saveClassification(label: string, resumeCanvas = false) {
    if (!manifestId || !selectedId || !selectedDetailReady || linkedTaskCompleted || busy || annotationSaveInFlight.current || classificationWriteInFlight.current) return;
    const nextItems = label && classificationAutoAdvance
      ? [...filteredItems.slice(selectedQueueIndex + 1), ...filteredItems.slice(0, Math.max(0, selectedQueueIndex))]
      : [];
    const target = nextItems.find((item) => !item.has_classification) ?? nextItems[0];
    classificationWriteInFlight.current = true;
    setOperation("writing");
    setError("");
    setClassification(label);
    try {
      if (target && dirty && !await persistCurrentAnnotation()) return;
      const saved = await api.saveClassification(manifestId, selectedId, label);
      const work = saved?.work_state ? { work_state: saved.work_state, work_reason: saved.work_reason } : {};
      setDetail((current) => current?.item.item_id === selectedId && saved?.revision === current.revision
        ? { ...current, work_revision: saved.work_revision, item: { ...current.item, ...work } } : current);
      setWorkspace((current) => current?.manifest_id === manifestId ? {
        ...current,
        items: current.items.map((item) => item.item_id === selectedId ? { ...item, ...work, classification: label, has_classification: Boolean(label) } : item),
      } : current);
      markReviewConfirmed(false);
      if (target) {
        selectItem(target.item_id, filteredItems.indexOf(target), resumeCanvas);
        if (!resumeCanvas) classificationCard.current?.focus({ preventScroll: true });
        setNotice(`已設定分類「${label}」，已開啟 ${imageDisplayName(target)}`);
      }
    } catch (reason) {
      setClassification(classification);
      setError(shortError(reason));
    } finally {
      classificationWriteInFlight.current = false;
      setOperation(null);
    }
  }

  function changeReviewNote(value: string) {
    setReviewComment(value);
    if (value === (detail?.item.review_comment ?? "")) reviewDrafts.current.delete(reviewDraftKey);
    else reviewDrafts.current.set(reviewDraftKey, value);
  }

  async function decideWork(action: WorkAction, advance = false) {
    if (workBlocked || !detail?.work_revision || reviewWriteInFlight.current || annotationSaveInFlight.current ||
        classificationWriteInFlight.current || (workState === "excluded" && action !== "reset") ||
        (action === "verify" && !canVerify) || (action === "confirm_negative" && workState !== "unlabeled") ||
        (action === "exclude" && !reviewComment.trim())) return;
    // The session changes on either a manifest or an item switch, including a round trip.
    const session = annotationSession.current;
    const successor = advance && selectedQueueIndex >= 0 ? filteredItems[selectedQueueIndex + 1]?.item_id : undefined;
    reviewWriteInFlight.current = true;
    setOperation("writing");
    setError("");
    setNotice("");
    try {
      const result = await api.decide(manifestId, selectedId, action, detail.work_revision, reviewComment);
      if (session !== annotationSession.current) return;
      const patch = {
        work_state: result.work_state, work_reason: result.work_reason,
        review_status: result.status, review_comment: result.comment, review_negative: result.review_negative,
        reviewer: result.reviewer, reviewed_at: result.timestamp,
        has_annotation: detail.annotation.shapes.length > 0 || result.review_negative,
      };
      reviewDrafts.current.delete(reviewDraftKey);
      setReviewComment(result.comment);
      setDetail((current) => current?.item.item_id === selectedId
        ? { ...current, work_revision: result.work_revision, item: { ...current.item, ...patch } } : current);
      setWorkspace((current) => {
        if (current?.manifest_id !== manifestId) return current;
        const items = current.items.map((item) => item.item_id === selectedId ? { ...item, ...patch } : item);
        const annotated = items.filter((item) => item.has_annotation).length;
        return { ...current, items, annotated, pending: Math.max(0, current.total - annotated) };
      });
      markReviewConfirmed(false);
      if (advance && (result.work_state === "verified" || action === "flag" || action === "confirm_negative")) {
        if (successor) {
          const leavesFilter = statusFilter === workState;
          selectItem(successor, selectedQueueIndex + (leavesFilter ? 0 : 1), true);
        } else setNotice(action==="verify"?"已核驗，這是目前篩選的最後一張。":"已完成判定，這是目前篩選的最後一張。");
      }
    } catch (reason) {
      if (session === annotationSession.current) setError(reason instanceof Error && "status" in reason && reason.status === 409
        ? "工作版本已變更，已保留草稿與原因，請重新載入比對。" : `判定失敗，請重試。${shortError(reason)}`);
    } finally {
      reviewWriteInFlight.current = false;
      setOperation(null);
    }
  }

  function changeReviewAdvance(enabled: boolean) {
    setReviewAutoAdvance(enabled);
    preferences.setItem(REVIEW_ADVANCE_KEY, String(enabled));
  }

  function openGalleryDetail(itemId: string) {
    void afterSavingAnnotation(() => {
      if (itemId !== selectedId) selectItem(itemId, filteredItems.findIndex((item) => item.item_id === itemId));
      setNotice("");
      setReviewGalleryTarget({ manifestId, itemId });
    }, "切換圖片前無法保存");
  }

  function changeReviewLayout(gallery: boolean) {
    setReviewGalleryTarget(null);
    setReviewGallery(gallery);
    const position = selectedQueueIndex >= 0 ? selectedQueueIndex : listPage * pageSize;
    setPage(Math.floor(position / (gallery ? REVIEW_GALLERY_PAGE_SIZE : ITEM_PAGE_SIZE)));
  }

  function refreshGalleryDetail() {
    setError("");
    setNotice("");
    void refreshWorkspace().then(() => {
      setThumbnailRevision((current) => current + 1);
    });
  }

  function selectReviewScope(filter: ReviewFilter) {
    const nextFilter = filter === statusFilter ? "all" : filter;
    const queue = filterItems(scopedItems, search, nextFilter, classificationFilter, "all", labelFilter, reviewObjectFilter);
    const position = queue.findIndex((item) => item.item_id === selectedId);
    void afterSavingAnnotation(() => {
      setStatusFilter(nextFilter);
      if (position < 0 && queue[0]) selectItem(queue[0].item_id, 0);
      else setPage(Math.floor(Math.max(0, position) / pageSize));
    }, "切換審核清單前無法保存");
  }

  async function updateReview(status: "approved" | "rejected" | "pending", negative = false, galleryItemId?: string) {
    const item = galleryItemId ? scopedItems.find((candidate) => candidate.item_id === galleryItemId) : currentItem;
    if (!manifestId || !item || busy || dirty || linkedTaskCompleted || reviewWriteInFlight.current || (!galleryItemId && !reviewReady)) return;
    const itemId = item.item_id;
    const isSelected = itemId === selectedId;
    const draftKey = `${manifestId}:${itemId}`;
    const comment = reviewDrafts.current.get(draftKey) ?? (isSelected && selectedDetailReady ? reviewComment : item.review_comment ?? "");
    reviewWriteInFlight.current = true;
    setOperation("writing");
    setError("");
    try {
      const result = negative
        ? await api.review(manifestId, itemId, status, comment, true)
        : await api.review(manifestId, itemId, status, comment);
      const review = {
        ...(result.work_state && { work_state: result.work_state, work_reason: result.work_reason }),
        review_status: status,
        review_comment: result.comment ?? comment,
        review_negative: Boolean(result.review_negative),
        reviewer: result.reviewer,
        reviewed_at: result.timestamp,
        has_annotation: (item.shape_count ?? item.shapes?.length ?? (isSelected ? detail?.annotation.shapes.length : 0) ?? 0) > 0 || Boolean(result.review_negative),
      };
      const applyReview = (candidate: Item) => candidate.item_id === itemId ? { ...candidate, ...review } : candidate;
      reviewDrafts.current.delete(draftKey);
      if (isSelected) {
        setReviewComment(review.review_comment);
        setDetail((current) => current?.item.item_id === itemId ? { ...current, work_revision: result.work_revision, item: { ...current.item, ...review } } : current);
      }
      setWorkspace((current) => {
        if (!current || current.manifest_id !== manifestId) return current;
        const items = current.items.map(applyReview);
        const annotated = items.filter((item) => item.has_annotation).length;
        return { ...current, items, annotated, pending: Math.max(0, current.total - annotated) };
      });
      markReviewConfirmed(false);
      const message = negative ? "已確認為負樣本" : status === "approved" ? "已核准這張圖片" : status === "rejected" ? "已退回這張圖片" : "已重設為待審";
      if (status !== "pending") setLastReview({ manifestId, itemId, name: imageDisplayName(item) });
      if (reviewAutoAdvance && !galleryItemId && status !== "pending") {
        const queue = filterItems(scopedItems.map(applyReview), search, statusFilter, classificationFilter, "all", labelFilter, reviewObjectFilter);
        const pendingOnly = statusFilter === "all" || statusFilter === "review-pending";
        const candidates = queue.filter((item) => item.item_id !== selectedId &&
          (!pendingOnly || !item.review_status || item.review_status === "pending"));
        const laterIds = new Set(scopedItems.slice(selectedItemIndex + 1).map((item) => item.item_id));
        const target = candidates.find((item) => laterIds.has(item.item_id)) ?? (pendingOnly ? candidates[0] : undefined);
        if (target) {
          selectItem(target.item_id, queue.findIndex((item) => item.item_id === target.item_id));
          setNotice(`${message}，已開啟 ${imageDisplayName(target)}`);
        } else {
          setNotice(`${message}，目前沒有下一張符合條件的影像`);
        }
      } else {
        setNotice(message);
      }
    } catch (reason) {
      setError(`審核未保存：${shortError(reason)}`);
    } finally {
      reviewWriteInFlight.current = false;
      setOperation(null);
    }
  }

  function saveAndAdvance() {
    if (stage !== "workspace" || !selectedDetailReady || gestureActive || blockingOperation ||
        saveConflict || annotationReadOnly || segmentationActive || currentModelOverlay?.review) return;
    if (savingInPlace && nextItem) {
      advanceAfterSave.current = { item: selectedId, next: nextItem.item_id, revision: annotationEditRevision.current };
      return;
    }
    if (!nextItem) {
      if (dirty || assignedLvHandoff) void saveInPlace(false);
      else setNotice("已是目前清單最後一張。");
      return;
    }
    chooseItem(nextItem.item_id, "canvas");
  }

  function saveFromEditor() {
    if (viewer) {
      if (viewer.manifest !== manifestId || viewer.item !== selectedId || !selectedDetailReady ||
          busy || annotationReadOnly || saveConflict || segmentationActive || !detail) return;
      if (currentModelOverlay?.review || canvasHandoffBlock) {
        setError("請先完成目前的編輯或 AI 預標註複查，再返回 Viewer。");
        return;
      }
      try { setError(""); viewer.submit(detail.annotation); }
      catch (reason) { setError(shortError(reason)); }
      return;
    }
    if (assignedLvHandoff || stage !== "workspace" || !annotationAutoAdvance || !nextItem) {
      void saveInPlace(false);
      return;
    }
    const resumeCanvas = document.activeElement instanceof HTMLCanvasElement;
    void afterSavingAnnotation(() => {
      selectItem(nextItem.item_id, filteredItems.indexOf(nextItem), resumeCanvas);
    }, "保存標注失敗");
  }

  function changeAnnotationAdvance(enabled: boolean) {
    setAnnotationAutoAdvance(enabled);
    preferences.setItem(ANNOTATION_ADVANCE_KEY, String(enabled));
  }

  async function changeAnnotationAutoSave(enabled: boolean) {
    if (savingAutoSavePreference) return;
    setSavingAutoSavePreference(true);
    try {
      if (supportsAutoSavePreference.current) {
        const saved = await api.saveAnnotationAutoSave(enabled);
        if (saved.enabled !== enabled) throw new Error("本機服務未確認設定。");
      } else {
        preferences.setItem(ANNOTATION_AUTO_SAVE_KEY, String(enabled));
      }
      setAutoSavePreferenceError("");
      if (enabled) autoSaveFailedRevision.current = -1;
      setAnnotationAutoSave(enabled);
    } catch (reason) {
      setAutoSavePreferenceError(`自動保存設定未變更：${shortError(reason)}`);
    } finally {
      setSavingAutoSavePreference(false);
    }
  }

  async function updateLabels(action: string, body: Record<string, unknown>, onSuccess?: () => void) {
    if (!manifestId || busy || dirty) return;
    setOperation("writing");
    const refreshLabelEdits = async () => {
      // A bulk operation can rewrite sidecars even if a later file fails.
      setDetail(null);
      markReviewConfirmed(false);
      await refreshWorkspace();
      setThumbnailRevision((current) => current + 1);
    };
    try {
      const result = await api.labelAction(manifestId, action, body) as { updated: number; labels: LabelAnalysis };
      setLabelAnalysis(result.labels);
      if (result.updated > 0) await refreshLabelEdits();
      onSuccess?.();
      setNotice(`已更新 ${result.updated} 個標注`);
    } catch (reason) {
      await refreshLabelEdits();
      setError(shortError(reason));
    } finally {
      setOperation(null);
    }
  }

  function mergeSelectedLabels() {
    if (!manifestId || !canMergeLabels) return;
    const sourceNames = mergeSources.join("、");
    const confirmed = window.confirm(
      "合併標籤「" + sourceNames + "」到「" + mergeTo + "」？預估會修改 " + mergeSourceFiles
      + " 次標注檔案（來源標籤分別計數，可能重複），涉及 " + mergeSourceShapes
      + " 個框和 " + mergeSourceClassifications + " 個圖片分類值。",
    );
    if (!confirmed) return;
    void updateLabels("merge", { sources: mergeSources, target: mergeTo }, () => {
      setMergeFrom([]);
      setMergeTo("");
    });
  }

  async function launchTool(itemId = selectedId, requestedTool = tool) {
    if (!manifestId || !itemId || busy || linkedTaskCompleted || annotationSaveInFlight.current) return;
    annotationSaveInFlight.current = dirty;
    setOperation("processing");
    setError("");
    try {
      if (!await persistCurrentAnnotation()) return;
      if (itemId !== selectedId) selectItem(itemId, filteredItems.findIndex((item) => item.item_id === itemId));
      imagePrefetch.clear();
      const result = await api.launchTool(manifestId, itemId, requestedTool, requestedTool === tool ? toolExecutable : "");
      setNotice(result?.managed_folder ? "已要求 X-AnyLabeling 開啟批次工作副本中的目前圖片" : "已要求本機標注工具開啟目前圖片");
    } catch (reason) {
      setError(shortError(reason));
    } finally {
      if (requestedTool === "x-anylabeling") setExternalToolSessionRevision((revision) => revision + 1);
      annotationSaveInFlight.current = false;
      setOperation(null);
    }
  }

  function previewQueue(request: QueueModelPreviewRequest) {
    const [itemId] = request.itemIds;
    if (!manifestId || !itemId || linkedTaskCompleted) return;
    void afterSavingAnnotation(() => {
      if (request.scope === "single" && itemId !== selectedId) selectItem(itemId, filteredItems.findIndex((item) => item.item_id === itemId));
      setCanvasFocus(false);
      setInspector("model");
      showPanel("inspector", true);
      if (compact) showPanel("queue", false);
      setQueuePreviewRequest({ ...request, manifestId });
    }, "無法保存目前標注以繼續 AI 預標注");
  }

  function toggleFormat(format: string) {
    setExportFormats((current) => current.includes(format) ? current.filter((item) => item !== format) : [...current, format]);
  }

  async function revealExport(exportId: string) {
    if (busy || !manifestId) return;
    setError("");
    try {
      await api.revealExport(manifestId, exportId);
    } catch (reason) {
      setError(shortError(reason));
    }
  }

  async function exportDataset() {
    if (!manifestId || !exportScope || maskExportBlocked) return;
    if (exportConfirmationCount > 0 && !allowPartial) {
      setError(exportPolicy === "streamlit" ? "請完成待標注影像，或確認依 Streamlit 規則匯出。"
        : "請先處理未符條件的影像，或勾選允許部分匯出。");
      return;
    }
    if (!reviewConfirmed) {
      setError("請先在審核階段確認已完成必要檢查。");
      return;
    }
    if (!exportDir.trim() || exportFormats.length === 0) {
      setError("請選擇至少一種匯出格式並填寫輸出資料夾。");
      return;
    }
    setOperation("writing");
    setError("");
    setExportResult(null);
    try {
      const result = await api.export(manifestId, {
        export_formats: exportFormats,
        ...directoryParams(exportFolder, "export_dir", "output_grant_id"),
        allow_partial: allowPartial,
        scope_policy: exportPolicy,
        ...(exportApprovedOnly ? { approved_only: true } : {}),
        scope_revision: exportScope.revision,
        enable_split: enableSplit,
        split_train: split.train,
        split_val: split.val,
        split_test: split.test,
        stratified: split.stratified,
      });
      setExportResult(result);
      if (result.mode === "scope_changed" && result.scope) {
        setExportScope(result.scope);
        setAllowPartial(false);
        checkedExportRevision.current = "";
        markReviewConfirmed(false);
      }
      if (result.mode === "done") {
        setNotice("匯出完成");
        const history = await api.exports(manifestId);
        setExportHistory(history.exports);
      }
    } catch (reason) {
      setError(shortError(reason));
    } finally {
      setOperation(null);
    }
  }

  function clearFilters(resetConfidence = true) {
    setSearch("");
    setPage(0);
    setStatusFilter("all");
    setClassificationFilter("all");
    if (resetConfidence && sample) setSampleState(undefined);
    else if (resetConfidence) updateConfidence({ mode: "all", sortLowest: false });
    setLabelFilter("all");
    setReviewObjectFilter("all");
  }

  function continueAnnotation() {
    const first = pendingAnnotations[0];
    if (!first) return;
    void afterSavingAnnotation(() => {
      if (!constrainedQueue) {
        clearFilters();
        setStatusFilter("pending");
      }
      if (first.item_id !== selectedId) selectItem(first.item_id, constrainedQueue ? filteredItems.indexOf(first) : 0, true);
      else jumpToCanvas();
    }, "切換待標注圖片前無法保存");
  }

  function changeStage(next: Stage, nextPanel?: DataPanel) {
    if (viewer && next !== "workspace") return;
    if (next === stage && !nextPanel) return;
    if (stage === "analysis" && (analysisSlice || (analysisPanel === "samples" && scopeChips.length)) && (next === "workspace" || next === "review")) {
      openAnalysisSlice(next);
      return;
    }
    void afterSavingAnnotation(() => {
      if (stage === "analysis") rememberAnalysisScroll();
      if (next === "analysis") {
        setAnalysisVisited(true);
        if (analysisSlice) setAnalysisPanel("samples");
      }
      setStage(next);
      if (nextPanel) setPanel(nextPanel);
      clearFilters(false);
      if (analysisSlice && (next === "workspace" || next === "review") && selectedItemIndex >= 0) {
        setPage(Math.floor(selectedItemIndex / (next === "review" && reviewGallery ? REVIEW_GALLERY_PAGE_SIZE : ITEM_PAGE_SIZE)));
      }
    }, "切換工作階段前無法保存");
  }

  function rememberAnalysisScroll() {
    analysisScrollTop.current = document.scrollingElement?.scrollTop ?? 0;
  }

  function openAnalysisSlice(next: "workspace" | "review", itemId = analysisSelectedId || selectedId, showReviewDetail = false) {
    if (!analysis) return;
    const items = analysis.samples.map((sample) => sample.item);
    const position = items.findIndex((item) => item.item_id === itemId);
    const target = items[Math.max(0, position)]?.item_id ?? "";
    void afterSavingAnnotation(() => {
      rememberAnalysisScroll();
      clearFilters(false);
      if (!analysisScope) setAnalysisScope({ ids: new Set(items.map((item) => item.item_id)) });
      setAnalysisSelectedId(target);
      if (target !== selectedId) selectItem(target, -1);
      setPage(Math.floor(Math.max(0, position) / (next === "review" && reviewGallery ? REVIEW_GALLERY_PAGE_SIZE : ITEM_PAGE_SIZE)));
      if (next === "review" && reviewGallery && showReviewDetail && target) {
        setNotice("");
        setReviewGalleryTarget({ manifestId, itemId: target });
      }
      setStage(next);
    }, "切換工作階段前無法保存");
  }

  function releaseAnalysisSlice() {
    void afterSavingAnnotation(() => {
      setAnalysisScope(null);
      if (stage === "workspace" || stage === "review") {
        clearFilters(false);
        const position = allItems.findIndex((item) => item.item_id === selectedId);
        if (position < 0 && allItems[0]) selectItem(allItems[0].item_id, 0);
        else setPage(Math.floor(Math.max(0, position) / pageSize));
      }
    }, "離開分析切片前無法保存");
  }

  function exportAnalysisSlice() {
    const items = analysis?.samples.map((sample) => sample.item) ?? [];
    if (busy || items.length === 0) return;
    try {
      downloadAnalysisCsv(items, analysisScope?.name ?? currentManifest?.name);
    } catch (reason) {
      setError(`無法匯出分析 CSV：${shortError(reason)}`);
    }
  }

  function captureAnalysisSlice() {
    const itemIds = analysis?.samples.map(({ item }) => item.item_id) ?? [];
    const preferredId = analysisSelectedId || selectedId;
    return { filters: analysisFilters, itemIds, selectedId: itemIds.includes(preferredId) ? preferredId : itemIds[0] ?? null };
  }

  function restoreAnalysisSlice(slice: SavedAnalysisSlice) {
    const itemIds = new Set(slice.itemIds);
    const available = allItems.filter((item) => itemIds.has(item.item_id));
    const preferred = available.find((item) => item.item_id === slice.selectedId);
    setAnalysisFilters(slice.filters);
    setAnalysisScope({ ids: itemIds, name: slice.name });
    setAnalysisSelectedId(preferred?.item_id ?? available[0]?.item_id ?? "");
    const missing = slice.itemIds.length - available.length;
    setError("");
    setNotice(`已載入「${slice.name}」 · ${available.length.toLocaleString()} 張${missing ? ` · ${missing.toLocaleString()} 張已不在目前資料集` : ""}`);
  }

  function markReviewConfirmed(checked: boolean) {
    setReviewConfirmed(checked);
    if (manifestId) preferences.setItem(reviewKey(manifestId), String(checked));
  }

  function changeStatusFilter(value: string) {
    setStatusFilter(value);
    setPage(0);
  }

  const heading = <div className="workbench-heading"><div><h1>{stage === "workspace" ? "標注工作台" : "審核佇列"}</h1>
            {stage === "workspace" && manifestId && !analysisSlice && <div className="workbench-totals" aria-label="資料集進度">
              <span><strong>{(workspace?.annotated ?? 0).toLocaleString()}</strong> / {imageCount.toLocaleString()} 張已標注</span>
              {imageCount > 0 && <progress aria-label="標注完成度" value={workspace?.annotated ?? 0} max={imageCount} />}
              <span className="pending-count">待標註 {pendingAnnotations.length.toLocaleString()} 張</span>
              <span><strong>{allItems.filter((item) => item.has_classification).length.toLocaleString()}</strong> 張已分類</span>
            </div>}
          </div><div className="workbench-actions">
            {stage === "workspace" && workspace?.folder_access === "resend" &&
              <span role="status">請從 VisualLatent 重新送出這批影像以恢復 SAM 授權</span>}
            {stage === "workspace" && workspace?.folder_access === "renew" && <button className="grant-renew" type="button"
              disabled={busy || directoryPicker.pending} title="選取原影像資料夾即可恢復強化預覽與本機 SAM，並保留現有標註"
              onClick={() => void renewFolder().catch(reason => setError(shortError(reason)))}>重新授權資料夾</button>}
            {pendingAnnotations.length > 0 && <button className="secondary-button continue-annotation" type="button" onClick={continueAnnotation}
              disabled={busy || linkedTaskCompleted} title={constrainedQueue ? "前往目前篩選中的第一張待標注影像" : "前往第一張待標注影像"}>
              {pendingAnnotations.length === 1 ? "標注最後 1 張" : `繼續標注（${pendingAnnotations.length}）`}
            </button>}
            {stage==="workspace" && !viewer && manifestId && <>
              <button type="button" className="flow-entry" aria-pressed={fast} disabled={busy||!!canvasHandoffBlock||!selectedDetailReady}
                onClick={()=>{setFast(!fast);editorColumn.current?.querySelector("canvas")?.focus({preventScroll:true});}}>快標</button>
              <button type="button" className="flow-entry" disabled={busy||!!baseCloseReason||!selectedDetailReady||annotationReadOnly||!!canvasHandoffBlock||!!saveConflict||segmentationActive||!!currentModelOverlay?.review}
                title="批次 SAM、AI 流程、漏報挖掘、版本與健檢" onClick={()=>setLab(true)}>工具箱</button>
            </>}
            <button className="quiet-button studio-refresh" title="重新掃描資料夾" onClick={() => {
              void refreshWorkspace().then(() => setThumbnailRevision((current) => current + 1));
            }} disabled={!manifestId || busy || dirty} type="button"><svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M20 10a8 8 0 1 0 0 5M20 4v6h-6"/></svg><span>↻ 重新掃描</span></button>
            {stage === "workspace" && manifestId && <div className="workbench-layout-controls" role="group" aria-label="工作台版面">
              <button hidden={canvasFocus} ref={panels.queueToggle} className="panel-toggle queue-toggle" type="button"
                aria-controls="annotation-image-queue" aria-expanded={queueOpen} title={queueOpen ? "收合影像清單" : "展開影像清單"}
                onClick={() => panels.toggle("queue")}>{compact ? "影像清單" : "影像側欄"}</button>
              <button className="canvas-focus-toggle" title={canvasFocus ? "還原工作台" : "專注畫布"} aria-pressed={canvasFocus} aria-controls="annotation-workbench"
                onClick={() => {
                  setCanvasFocus(!canvasFocus);
                  if (!canvasFocus) editorColumn.current?.querySelector("canvas")?.focus({ preventScroll: true });
                }} disabled={busy} type="button"><span className="canvas-focus-icon" aria-hidden="true"><svg width="16" height="16" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.7"><path d="M2 7V2h5m4 0h5v5m0 4v5h-5m-4 0H2v-5"/></svg></span>{canvasFocus ? "還原工作台" : "專注畫布"}</button>
              <button hidden={canvasFocus} ref={panels.inspectorToggle} className="panel-toggle inspector-toggle" type="button"
                aria-controls="annotation-inspector" aria-expanded={inspectorOpen} title={inspectorOpen ? "收合檢查器" : "展開檢查器"}
                onClick={() => panels.toggle("inspector")}>檢查器</button>
            </div>}
            {stage === "review" && manifestId && <button className="quiet-button" type="button" aria-pressed={reviewGallery} disabled={busy}
              onClick={() => void afterSavingAnnotation(() => changeReviewLayout(!reviewGallery), "切換審核版面前無法保存")}>
              {reviewGallery ? "逐張審核" : "縮圖網格"}
            </button>}
          </div></div>;
  const queueFilters = <div className="filter-row"><select aria-label="影像篩選" value={statusFilter} onChange={(event) => changeStatusFilter(event.target.value)}>
                  <option value="all">全部狀態</option>
                  {stage === "workspace" && <optgroup label="工作狀態">{Object.entries(WORK_STATES).map(([value, label]) =>
                    <option value={value} key={value}>{label}</option>)}</optgroup>}
                  {stage === "workspace" ? <><option value="pending">待標注</option><option value="annotated">已標注</option><option value="unclassified">未分類</option><option value="classified">已分類</option></> : <><option value="review-pending">待審查</option><option value="approved">已核准</option><option value="rejected">已退回</option></>}
                </select><button className="filter-clear" disabled={!sample && statusFilter === "all" && classificationFilter === "all" && confidenceSettings.mode === "all" && !confidenceSettings.sortLowest && labelFilter === "all" && reviewObjectFilter === "all" && !search} onClick={() => clearFilters()} type="button">清除</button></div>;
  function switchStudioMode(mode: StudioMode) {
    setStudioMode(mode);
    setCanvasFocus(false);
    setFiltersOpen(mode === "explore");
    showPanel("queue", mode === "explore" || !compact);
    showPanel("inspector", true);
    setInspector(mode === "review" && currentModelOverlay ? "model" : "objects");
    if (mode !== "explore" || !compact) editorColumn.current?.querySelector("canvas")?.focus({ preventScroll: true });
  }
  const closeHint = closeWarning && <div className="notice close-warning" role="status">
    <span>{closeWarning}</span><button type="button" aria-label="隱藏關閉提示" onClick={() => setCloseWarning(null)}>×</button>
  </div>;
  if (loading) return <main className="boot-screen"><div className="brand-mark">A</div><p>正在連線到本機工作區…</p>{closeHint}</main>;

  return (
    <div className="app-shell">
      {lab && stage==="workspace" && detail && workspace && imageUrl && <WorkbenchLab key={manifestId}
        mid={manifestId} items={filteredItems} selected={selectedId} image={imageUrl} detail={detail}
        labels={canvasLabels} setup={pipeline.current} locks={lockedLabels} local={!workspace.lv_handoff_id&&!workspace.iwisc_task}
        close={()=>setLab(false)}
        navigate={id=>{setLab(false);chooseItem(id,"canvas");}}
        refresh={async()=>{await refreshWorkspace();setThumbnailRevision(n=>n+1);}}
        configure={()=>{setLab(false);setCanvasFocus(false);showPanel("inspector",true);setInspector("model");}}
        apply={value=>{setLab(false);setCanvasFocus(false);showPanel("queue",true);setFiltersOpen(true);applySample(value,true);}}/>}
      <header className={stage === "workspace" ? "topbar studio-topbar" : "topbar"}>
        <div className="brand-lockup"><div className="brand-mark" aria-hidden="true">A</div><strong>ANnoTation</strong></div>
        {viewer ? <span className="local-badge">Viewer 補標</span> : <nav className="stage-nav" aria-label="工作流程">
          {STAGES.filter(({ id }) => import.meta.env.MODE === "full-workflow" || (id !== "analysis" && id !== "review"))
            .map((item) => <button key={item.id} type="button" className={`stage-tab ${stage === item.id ? "active" : ""}`} aria-current={stage === item.id ? "page" : undefined} disabled={busy} onClick={() => changeStage(item.id)}>{item.label}</button>)}
        </nav>}
        {stage === "workspace" && <>
          <div role="group" aria-label="工作模式" className="studio-modes">
            {(["label", "review", "explore"] as const).map(mode => <button type="button" key={mode}
              disabled={busy} aria-pressed={studioMode === mode} onClick={() => switchStudioMode(mode)}>
              {{ label: "標註", review: "複查", explore: "探索" }[mode]}
            </button>)}
          </div>
          {heading}
        </>}
        <div className="topbar-right">
          {viewer && <>
            <form style={{display:"flex", gap:4}} onSubmit={event => {
              event.preventDefault();
              const label = newViewerLabel.trim();
              if (!label || busy) return;
              setViewerLabels(old => [...new Set([...old, label])]);
              setNewViewerLabel("");
            }}>
              <input style={{width:"8em"}} aria-label="新增類別名稱" placeholder="新增類別名稱"
                maxLength={255} value={newViewerLabel} disabled={busy} onChange={e => setNewViewerLabel(e.target.value)} />
              <button type="submit" className="quiet-button" disabled={busy || !newViewerLabel.trim()}>加入類別</button>
            </form>
            {projects.data.projects.length > 0 && (pinned ? <span role="status">已加入預覽副本</span> : <>
              <select className="dataset-switcher" aria-label="加入的專案" value={pinProject} disabled={busy}
                onChange={e => setPinProject(e.target.value)}>
                <option value="">選擇本機專案</option>
                {projects.data.projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
              <button className="quiet-button" type="button" disabled={!pinProject || busy || !selectedDetailReady}
                onClick={async () => {
                  if (!detail || viewer.item !== selectedId) return;
                  setSavingInPlace(true);
                  try {
                    await updateProject({project:pinProject, task:viewer.taskId, preview:viewer.preview,
                      annotation:detail.annotation}, "/viewer-copy");
                    setPinned(true);
                  } catch (e) { setError(shortError(e)); }
                  finally { setSavingInPlace(false); }
                }}>加入專案待辦</button>
            </>)}
          </>}
          {!viewer && manifests.length > 0 && <select className="dataset-switcher" aria-label="目前資料集" value={manifestId} disabled={busy} onChange={(event) => chooseManifest(event.target.value)}>
            {manifests.map((item) => <option key={item.manifest_id} value={item.manifest_id}>{item.name} · {item.item_count.toLocaleString()} 張</option>)}
          </select>}
          {viewer ? null : manifestId ? <ProjectBoard projects={projects} manifest={manifestId} item={selectedId}
            version={selectedDetailReady && !annotationReadOnly ? detail?.image_revision : undefined}
            disabled={busy || segmentationActive || !!saveConflict || !!canvasHandoffBlock || gestureActive}
            onOpen={async () => setManifests((await api.manifests()).manifests)}
            onNavigate={(mid,iid) => void afterSavingAnnotation(() => {
              setStage("workspace"); setCanvasFocus(false); setSampleState(undefined);
              setAnalysisScope(null); setAnalysisFilters(EMPTY_ANALYSIS_FILTERS); clearFilters();
              if (mid !== manifestId) {
                activateManifest(mid);
                if (iid) lastImageByManifest.current.set(mid,iid);
              } else if (iid && iid !== selectedId) {
                selectItem(iid,allItems.findIndex(row => row.item_id === iid),true);
              }
            }, "切換專案待辦前無法保存")}
            onSegment={stage === "workspace" && segmentationAvailable && !segmentationReason && selectedDetailReady && !annotationReadOnly ? () => void sendToSegmentation() : undefined}
            onReturn={assignedLvHandoff && selectedDetailReady ? saveFromEditor : undefined}
          /> : <span className="local-badge"><i aria-hidden="true" />本機工作區</span>}
        </div>
      </header>

      {viewer?.error && <div className="notice" role="alert">{viewer.error}</div>}
      <main className={`main-content${stage === "workspace" ? " studio-content" : ""}`}>
        {closeHint}
        {autoSavePreferenceError && <div className="notice error" role="alert">
          <span>{autoSavePreferenceError}</span>
          <button type="button" aria-label="關閉自動保存設定訊息" onClick={() => setAutoSavePreferenceError("")}>×</button>
        </div>}
        {saveConflict && detail && <div className="save-conflict" role="alert">
          <span><strong>影像或標注已在外部變更。</strong> 已保留草稿並暫停自動保存。</span>
          <button type="button" className="secondary-button" disabled={busy} onClick={() => setSaveConflict("comparing")}>檢視差異</button>
        </div>}
        {saveConflict === "comparing" && detail && <SaveConflictDialog manifestId={manifestId} draft={detail}
          onKeep={() => setSaveConflict("pending")} onReload={reloadConflict} />}
        {stage === "workspace" && !error && notice === "標注已保存"
          ? <span className="visually-hidden" role="status">{notice}</span>
          : (error || notice) && <div className={`notice ${error ? "error" : "success"}`} role={error ? "alert" : "status"}><span>{error || notice}</span><button onClick={() => { setError(""); setNotice(""); }} aria-label="關閉訊息" type="button">×</button></div>}
        {busy && !gestureActive && <div className="busy-line" aria-label="處理中"><span /></div>}

        {analysis && <div hidden={stage !== "analysis"}>
          {manifestId && <nav className="subnav analysis-subnav" aria-label="分析檢視">
            <button className={analysisPanel === "samples" ? "selected" : ""} aria-pressed={analysisPanel === "samples"}
              onClick={() => setAnalysisPanel("samples")} type="button">樣本分析</button>
            <button className={analysisPanel === "report" ? "selected" : ""} aria-pressed={analysisPanel === "report"}
              onClick={() => setAnalysisPanel("report")} type="button">資料集健康度</button>
          </nav>}
          <div hidden={Boolean(manifestId) && analysisPanel !== "samples"}>
          <DatasetAnalysis key={manifestId} manifestId={manifestId} result={analysis} active={stage === "analysis" && analysisPanel === "samples"}
            filters={analysisFilters} selectedId={analysisSelectedId || selectedId} busy={busy} thumbnailRevision={thumbnailRevision}
            pinned={Boolean(analysisSlice)} onReleaseSlice={releaseAnalysisSlice}
            onFiltersChange={(filters) => { setAnalysisFilters(filters); setAnalysisScope(null); }}
            onSelectPreview={setAnalysisSelectedId}
            onInspect={(itemId) => openAnalysisSlice("workspace", itemId)}
            onReview={(itemId, showDetail) => openAnalysisSlice("review", itemId, showDetail)}
            savedSlices={manifestId && <AnalysisSliceLibrary manifestId={manifestId} count={analysis.samples.length}
              busy={busy} capture={captureAnalysisSlice} onLoad={restoreAnalysisSlice} />}
            onExport={exportAnalysisSlice} onOpenData={() => changeStage("data")} />
          </div>
          {manifestId && analysisPanel === "report" && <DatasetReport manifestId={manifestId} manifest={currentManifest}
            active={stage === "analysis"} items={allItems} entries={exportHistory} busy={busy} onReveal={(id) => void revealExport(id)} />}
        </div>}

        {stage === "data" && <section className="page-section">
          <div className="page-heading"><div><h1>資料集與標籤</h1><p className="page-description">開啟影像資料夾，設定標注類別。</p></div></div>
          <nav className="subnav data-subnav" aria-label="資料集工具">
            <button className={panel === "source" ? "selected" : ""} onClick={() => setPanel("source")} type="button">資料來源</button>
            <button className={panel === "queue" || panel === "video" ? "selected" : ""} onClick={() => { setRequestedVideoSession(""); setPanel("queue"); }} type="button">統一標注佇列</button>
            <button className={panel === "labels" ? "selected" : ""} onClick={() => setPanel("labels")} type="button">標籤管理</button>
          </nav>
          {panel === "video" ? null : panel === "queue" ? <UnifiedAssetQueue
            onOpenImage={(nextManifestId, itemId) => void openImportedDataset({ manifest_id: nextManifestId }, itemId)}
            onOpenVideo={(sessionId) => { setRequestedVideoSession(sessionId); setVideoVisited(true); setPanel("video"); }} />
            : panel === "source" ? <div className="data-layout">
            <section className="card source-card"><div className="card-title"><span className="card-icon mint" aria-hidden="true"><svg width="23" height="23" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round"><path d="M2 6a2 2 0 0 1 2-2h5l3 3h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2Z"/><path d="M2 10h20"/></svg></span><div><h2>{sourceMode === "local" ? "開啟本機影像資料夾" : sourceMode === "remote" ? "從遠端 Service 載入資料集" : "載入 iWISC 標註任務"}</h2><p>{sourceMode === "local" ? "選擇含有圖片的資料夾作為工作來源" : sourceMode === "remote" ? "先連線取得資料集清單，再下載選取的資料集" : "選擇外部系統與任務，認領後將影像載入本機工作區"}</p></div></div>
              <form onSubmit={createDataset} className="form-stack">
                <label>來源類型<select aria-label="來源類型" value={sourceMode} onChange={(event) => { const value = event.target.value as "local" | "remote" | "iwisc"; setSourceMode(value); setRemoteDatasets([]); setRemoteDatasetId(""); setIwiscTasks([]); setIwiscTasksLoaded(false); setSelectedIwiscAntId(""); }}><option value="local">本機資料夾</option><option value="remote">遠端 Service</option><option value="iwisc">iWISC 任務</option></select></label>
                {sourceMode === "local" ? <>
                  {pendingLvHandoffs.length > 0 && <label>VisualLatent 待處理交辦<select aria-label="VisualLatent 待處理交辦"
                    value={selectedLvHandoff?.id ?? ""} disabled={busy || sourcePending}
                    onChange={(event) => selectLvHandoff(event.target.value)}>
                    <option value="" disabled>選擇一批交辦以填入資料夾</option>
                    {pendingLvHandoffs.map((handoff) => <option key={handoff.id} value={handoff.id}>{handoff.name}{handoff.task ? ` · ${handoff.task}` : ""}{handoff.count != null ? ` · ${handoff.count} 張` : ""}</option>)}
                  </select></label>}
                  <DirectoryPathField value={selectedLvHandoff ? (folderAccess === "path" ? selectedLvHandoff.folder_path : selectedLvHandoff.name) : sourceFolder}
                    onChange={(value) => { setFolderPath(value); setLvHandoffId(""); setFolderWarning(""); }} placeholder={sourcePlaceholder}
                    readOnly={folderAccess !== "path"} required
                    picker={sourcePickerAvailable ? { label: folderWarning ? "重新選擇影像資料夾…" : "選擇影像資料夾…", onClick: () => void choosePath("dataset"), disabled: busy || sourceLocked, pending: directoryPicker.pending } : undefined} />
                  {folderAccess === "failed" && <button type="button" className="quiet-button" onClick={() => setFolderAccess("checking")}>重新確認資料夾權限</button>}
                  {folderAccess === "grant" && !sourcePickerAvailable && <p className="field-help">請在 NativeApp 中選擇影像資料夾。</p>}
                  {folderWarning && <p className="field-help" role="alert">{folderWarning}</p>}
                  <label className="checkbox-row"><input type="checkbox" checked={recursive} onChange={(event) => setRecursive(event.target.checked)} /><span>包含子資料夾</span></label>
                  <ImageExtensions defaults={LOCAL_IMAGE_EXTENSIONS} value={imageExtensions} onChange={setImageExtensions} />
                  <button className="quiet-button" type="button" disabled={busy || !localSource}
                    onClick={() => void previewLocalFolder()}>掃描預覽</button>
                  {sourcePreview && <section className="local-source-preview" aria-label="資料來源掃描結果">
                    <strong>匯入前掃描結果</strong>
                    <p role="status">{sourcePreview.total.toLocaleString()} 張符合條件{sourcePreview.unreadable > 0 ? ` · ${sourcePreview.unreadable} 張無法讀取` : ""}</p>
                    {sourcePreview.total > 0 && <small>{Object.entries(sourcePreview.formats).map(([extension, count]) => `${extension.toUpperCase()} ${count.toLocaleString()}`).join(" · ")}</small>}
                    {sourcePreview.total === 0 && <p>沒有找到符合的圖片。請確認副檔名或包含子資料夾的選項。</p>}
                    <div className="source-preview-grid">{sourcePreview.samples.map((sample) => <figure key={sample.path}>
                      <div>{sample.jpeg ? <img alt="" src={`data:image/jpeg;base64,${sample.jpeg}`} /> : <span>無法預覽</span>}</div>
                      <figcaption title={sample.path}>{sample.path}</figcaption>
                    </figure>)}</div>
                  </section>}
                </> : sourceMode === "remote" ? <>
                  <label>Service Base URL<input aria-label="Service Base URL" type="url" value={remoteServiceUrl} onChange={(event) => { setRemoteServiceUrl(event.target.value); setRemoteDatasets([]); setRemoteDatasetId(""); }} placeholder="http://api.internal:8080" required /></label>
                  <button className="secondary-button" type="button" onClick={() => void loadRemoteDatasets()} disabled={busy || !remoteServiceUrl.trim()}>載入資料集清單</button>
                  {remoteDatasets.length > 0 && <>
                    <label>遠端資料集<select aria-label="遠端資料集" value={remoteDatasetId} onChange={(event) => setRemoteDatasetId(event.target.value)}>{remoteDatasets.map((item) => <option key={item.dataset_id} value={item.dataset_id}>{item.name}（{item.item_count} 張）</option>)}</select></label>
                    <label className="checkbox-row"><input type="checkbox" checked={overwriteRemote} onChange={(event) => setOverwriteRemote(event.target.checked)} /><span>重新下載（覆蓋現有）</span></label>
                  </>}
                </> : <>
                  <label>外部系統<select aria-label="外部系統" value={iwiscTenantId} onChange={(event) => { setIwiscTenantId(event.target.value); setIwiscTasks([]); setIwiscTasksLoaded(false); setSelectedIwiscAntId(""); }}>{iwiscTenants.map((tenant) => <option key={tenant.tenant_id} value={tenant.tenant_id}>{tenant.system_name} · {tenant.target_format}{tenant.has_api_token ? " · 已設定金鑰" : ""}{tenant.result_delivery_configured ? " · 已設定結果回傳" : ""}</option>)}</select></label>
                  {iwiscTenants.length === 0 && <p className="field-help">尚無連線。請在下方新增外部系統設定。</p>}
                  <label>您的使用者 ID（工號）<input aria-label="使用者 ID" value={iwiscUserId} onChange={(event) => setIwiscUserId(event.target.value)} placeholder="user001" /></label>
                  <button className="secondary-button" type="button" onClick={() => void loadIwiscTasks()} disabled={busy || !iwiscTenantId || !iwiscUserId.trim()}>查看任務清單</button>
                  {iwiscTasksLoaded && iwiscTasks.length === 0 && <p className="field-help">目前沒有可處理的任務。已完成任務不會列在這裡。</p>}
                  {iwiscTasks.length > 0 && <>
                    <div className="iwisc-task-list" data-testid="iwisc-task-list" aria-label="iWISC 任務清單">
                      {iwiscTasks.slice(iwiscTaskPage * 50, (iwiscTaskPage + 1) * 50).map((task) => <button className={`iwisc-task ${selectedIwiscAntId === task.ant_id ? "selected" : ""}`} key={task.ant_id} type="button" data-testid={`iwisc-task-${task.ant_id}`} aria-pressed={selectedIwiscAntId === task.ant_id} onClick={() => setSelectedIwiscAntId(task.ant_id)}>
                        <span className="iwisc-task-main"><strong>{task.ant_id}</strong><small>{task.ant_period ? `期間：${task.ant_period}` : ""}{Object.keys(task.external_context).length ? ` · ${Object.entries(task.external_context).map(([key, value]) => `${key}: ${value}`).join(" · ")}` : ""}</small></span>
                        <span className={`iwisc-task-status ${task.ant_active === 1 ? "in-progress" : "pending"}`}>{task.ant_active === 1 ? "標注中" : "待認領"}</span>
                        <span className="iwisc-task-action">{task.ant_active === 1 ? "繼續" : "選取"}</span>
                      </button>)}
                    </div>
                    {iwiscTasks.length > 50 && <div className="iwisc-pagination"><button type="button" className="secondary-button" disabled={iwiscTaskPage === 0} onClick={() => setIwiscTaskPage((page) => Math.max(0, page - 1))}>上一頁</button><span>第 {iwiscTaskPage + 1} / {Math.ceil(iwiscTasks.length / 50)} 頁</span><button type="button" className="secondary-button" disabled={(iwiscTaskPage + 1) * 50 >= iwiscTasks.length} onClick={() => setIwiscTaskPage((page) => page + 1)}>下一頁</button></div>}
                    <p className="field-help">已選任務：{selectedIwiscAntId || "尚未選取"}。僅受授權的使用者可認領受限制的任務。</p>
                  </>}
                  <details className="iwisc-connection">
                    <summary>新增外部系統連線</summary>
                    <label>連線別名<input aria-label="連線別名" value={newIwiscName} onChange={(event) => setNewIwiscName(event.target.value)} placeholder="AOI-Line-1" /></label>
                    <label>Service 位址<input aria-label="iWISC Service 位址" type="url" value={newIwiscUrl} onChange={(event) => setNewIwiscUrl(event.target.value)} placeholder="http://aoi-server:8080" /></label>
                    <label>標注結果格式<select aria-label="標注結果格式" value={newIwiscFormat} onChange={(event) => setNewIwiscFormat(event.target.value)}><option value="coco">COCO</option><option value="yolo-detection">YOLO detection</option><option value="labelme">LabelMe</option><option value="isat">ISAT</option></select></label>
                    <label>API 金鑰（可留空）<input aria-label="iWISC API 金鑰" type="password" autoComplete="new-password" value={newIwiscToken} onChange={(event) => setNewIwiscToken(event.target.value)} placeholder="由 IT 提供" /></label>
                    <label>結果回傳路徑（選填）<input aria-label="iWISC 結果回傳路徑" value={newIwiscResultPath} onChange={(event) => setNewIwiscResultPath(event.target.value)} placeholder="/tasks/{ant_id}/result" /></label>
                    {newIwiscResultPath.trim() && <>
                      <label>回傳 HTTP 方法<select aria-label="iWISC 回傳 HTTP 方法" value={newIwiscResultMethod} onChange={(event) => setNewIwiscResultMethod(event.target.value)}><option value="POST">POST</option><option value="PUT">PUT</option><option value="PATCH">PATCH</option></select></label>
                      <label>回傳任務 ID 欄位<select value={newIwiscResultTaskId} onChange={(event) => setNewIwiscResultTaskId(event.target.value)}><option value="task_id">task_id</option><option value="platform_task_id">platform_task_id（iWISC 模擬服務）</option></select></label>
                    </>}
                    <button className="secondary-button" type="button" onClick={() => void registerIwiscTenant()} disabled={busy || !newIwiscName.trim() || !newIwiscUrl.trim()}>新增連線</button>
                    <p className="field-help">金鑰儲存在本機工作區。回傳路徑可用 {'{ant_id}'} 和 {'{task_id}'}；留空時只在本機完成任務。</p>
                  </details>
                </>}
                <button className="primary-button" type="submit" disabled={busy || (sourceMode === "local" ? !localSource : sourceMode === "remote" ? !remoteServiceUrl.trim() || !remoteDatasetId : !iwiscTenantId || !iwiscUserId.trim() || !selectedIwiscAntId)}>{sourceMode === "local" ? "開啟資料夾並開始標注" : sourceMode === "remote" ? "下載資料集並開始標注" : "認領任務並載入影像"} <span>→</span></button>
              </form>
              <div className="source-note"><span>i</span><p>{sourceMode === "local" ? "圖片路徑只在本機服務中使用，不會傳送到外部伺服器。" : sourceMode === "remote" ? "遠端資料會下載至本機工作區，再由本機服務建立資料集。" : "iWISC 只在後端連接外部系統；任務影像下載至本機工作區後再由 React 開啟。"}</p></div>
            </section>
            <section className="card manifest-card">
              {sourceMode==="local" && (practice || !manifests.length) ? <>
                <div className="section-title"><div><h2>試著標注第一張圖</h2><p>不用準備資料夾，練習結果不會寫入檔案。</p></div>
                  {manifests.length>0 && <button type="button" className="text-action practice-return" onClick={()=>setPractice(false)}>返回最近使用</button>}
                </div>
                <FirstRunPractice disabled={busy || sourceLocked || directoryPicker.pending} canPick={sourcePickerAvailable}
                  onStart={()=>{
                    if (sourcePickerAvailable) void choosePath("dataset");
                    else document.querySelector<HTMLInputElement>(".source-card .directory-path-field input")?.focus();
                  }}/>
              </> : <>
              <div className="section-title"><div><h2>最近使用</h2><p>選擇資料集以繼續工作</p></div>
                {sourceMode==="local" && <button type="button" className="secondary-button" onClick={()=>setPractice(true)}>新手練習</button>}
                <span className="count-pill">{manifests.length} 個資料集</span></div>
              {currentManifest && selectedId && <button type="button" className="resume-work" disabled={busy}
                onClick={() => chooseManifest(manifestId, true)}>
                <strong>繼續上次工作</strong><span>{currentManifest.name} · {currentItem?.name}</span><b aria-hidden="true">→</b>
              </button>}
              {manifests.length === 0 ? <div className="empty-card"><span>▦</span><h3>還沒有資料集</h3><p>{folderAccess === "path" && !directoryPicker.available ? "輸入本機資料夾路徑開始標注。" : "選擇影像資料夾開始標注。"}</p></div> : <div className="manifest-list">{manifests.map((item) => <button key={item.manifest_id} className={`manifest-row ${manifestId === item.manifest_id ? "current" : ""}`} onClick={() => chooseManifest(item.manifest_id, true)} disabled={busy} type="button">
                <span className="dataset-file-icon">▧</span><span className="manifest-name"><strong>{item.name}</strong><small>{item.source_type === "folder" ? "本機資料夾" : item.source_type}</small></span><span className="manifest-count">{item.item_count.toLocaleString()} <small>張</small></span><span className="row-arrow">›</span>
              </button>)}</div>}
              </>}
            </section>
          </div> : <div className="labels-layout">
            <section className="card label-config"><div className="section-title"><div><h2>類別設定</h2><p>供 Canvas 標注工具與快速分類使用</p></div></div>
              <label>框選標籤<textarea rows={7} value={labelsText} onChange={(event) => setLabelsText(event.target.value)} placeholder={'scratch\ndent\nstain'} /></label><span className="field-help">每行一個類別名稱。既有多邊形與其他形狀會在編輯矩形框時保留。</span>
              <label>整張圖片分類<textarea rows={5} value={classificationLabelsText} onChange={(event) => setClassificationLabelsText(event.target.value)} placeholder={'OK\nNG\n待確認'} /></label>
              <label>外部標注工具<select value={tool} onChange={(event) => { setTool(event.target.value); setToolExecutable(""); }}><option value="x-anylabeling">X-AnyLabeling</option><option value="labelme">LabelMe</option><option value="isat">ISAT-SAM</option></select></label>
              <label>工具執行檔路徑（選填）<input value={toolExecutable} onChange={(event) => setToolExecutable(event.target.value)} placeholder="留空時使用系統已安裝的工具" /></label>
              <button className="primary-button" disabled={!manifestId || busy} onClick={() => void saveSettings()} type="button">保存工作區設定 <span>→</span></button>
            </section>
            <section className="card label-stats"><div className="section-title"><div><h2>標籤使用狀況</h2><p>{labelAnalysis?.total_items ?? imageCount} 張圖片的掃描結果</p></div><button className="quiet-button" onClick={() => api.labels(manifestId).then(setLabelAnalysis).catch((reason: unknown) => setError(shortError(reason)))} type="button"><svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M20 10a8 8 0 1 0 0 5M20 4v6h-6"/></svg><span>↻ 重新掃描</span></button></div>
              {labelAnalysis?.label_map && Object.keys(labelAnalysis.label_map).length ? <div className="label-table"><div className="label-table-head"><span>標籤</span><span>框數 / 圖片</span><span>操作</span></div>{Object.entries(labelAnalysis.label_map).map(([label, imageCount]) => <div className="label-table-row" key={label}><span className="label-tag">{label}</span><span>{labelAnalysis.label_counts[label] ?? 0}<small>{imageCount} 張圖片</small></span><div><button className="text-action" onClick={() => { setRenameFrom(label); setRenameTo(label); }} type="button">改名</button><button className="text-action danger-text" onClick={() => { if (window.confirm(`確定刪除「${label}」？這會影響 ${imageCount} 張圖片。`)) void updateLabels("delete", { label }); }} type="button">刪除</button></div></div>)}</div> : <div className="empty-card compact"><span>◇</span><h3>尚無框選標籤</h3><p>開始標注後，標籤統計會顯示在這裡。</p></div>}
              {labelAnalysis?.near_dupes?.length ? <div className="duplicate-list"><h3>可能相近的標籤</h3>{labelAnalysis.near_dupes.map(([first, second, similarity]) => <p key={`${first}:${second}`}><span>{first}</span><i>↔</i><span>{second}</span>{typeof similarity === "number" && <small>相似度 {similarity.toLocaleString("zh-TW", { style: "percent", maximumFractionDigits: 1 })}</small>}</p>)}</div> : null}
              {renameFrom && <div className="inline-edit"><h3>重新命名標籤</h3><p className="field-help">將更新 {labelAnalysis?.label_map[renameFrom] ?? 0} 張圖片中的標籤。</p><div className="inline-fields"><input aria-label="原標籤" value={renameFrom} onChange={(event) => setRenameFrom(event.target.value)} /><span>→</span><input aria-label="新標籤" value={renameTo} onChange={(event) => setRenameTo(event.target.value)} /></div><div className="inline-actions"><button className="quiet-button" onClick={() => setRenameFrom("")} type="button">取消</button><button className="primary-button small-button" disabled={!renameTo.trim() || renameTo === renameFrom} onClick={() => { void updateLabels("rename", { old: renameFrom, new: renameTo }); setRenameFrom(""); }} type="button">確認改名</button></div></div>}
              {labelAnalysis?.label_map && Object.keys(labelAnalysis.label_map).length > 1 && <div className="merge-box"><h3>合併標籤</h3><div className="inline-fields"><select aria-label="選擇要合併的標籤" multiple value={mergeFrom} onChange={(event) => setMergeFrom(Array.from(event.target.selectedOptions, (option) => option.value))}>{Object.keys(labelAnalysis.label_map).map((label) => <option key={label}>{label}</option>)}</select><span>→</span><select aria-label="合併後保留的標籤" value={mergeTo} onChange={(event) => setMergeTo(event.target.value)}><option value="">選擇目標</option>{Object.keys(labelAnalysis.label_map).map((label) => <option key={label}>{label}</option>)}</select></div>
                {canMergeLabels && <div className="merge-impact-preview" data-testid="merge-impact-preview" role="status"><strong>合併影響預覽</strong><span>來源「{mergeSources.join("、")}」預估會修改 {mergeSourceFiles} 次標注檔案（來源標籤分別計數，可能重複），包含 {mergeSourceShapes} 個框與 {mergeSourceClassifications} 個圖片分類值。</span><span>目標「{mergeTo}」目前有 {mergeTargetImages} 張圖片、{mergeTargetShapes} 個框與 {mergeTargetClassifications} 個圖片分類值。</span></div>}
                <button className="quiet-button" disabled={!canMergeLabels || busy} onClick={mergeSelectedLabels} type="button">合併選取標籤</button></div>}
            </section>
          </div>}
        </section>}

        {videoVisited && <div className="page-section" hidden={stage !== "data" || panel !== "video"}>
          <VideoTrackingPanel active={stage === "data" && panel === "video"} onDirtyChange={setVideoDirty} requestedSessionId={requestedVideoSession} />
        </div>}
        {(stage === "workspace" || stage === "review") && <section className={`workbench-page${stage === "workspace" ? " annotation-studio" : ""}`}>
          {stage === "review" && heading}
          {analysisSlice && <div className="analysis-scope" aria-label="目前分析切片">
            <div className="analysis-scope-info">
              <strong title={analysisScope?.name}>{analysisScope?.name ?? "分析切片"} · {scopedItems.length.toLocaleString()} 張</strong>
              {scopeChips.map(({ key, label, value }) => <span className="analysis-scope-chip" key={key} title={`${label} · ${value}`}>{label} · {value}</span>)}
            </div>
            <div className="analysis-scope-actions">
              <button className="text-action" type="button" onClick={() => changeStage("analysis")} disabled={busy}>回到分析</button>
              <button className="quiet-button" type="button" onClick={releaseAnalysisSlice} disabled={busy}>顯示全部影像</button>
            </div>
          </div>}
          {duplicateHandoff && <section className="card handoff-review-context" data-testid="handoff-review-context" aria-label="重複影像成對覆核資訊">
            <div className="handoff-review-heading"><div><p className="eyebrow">LV DUPLICATE REVIEW</p><h2>重複影像成對覆核</h2><p>這批有 {duplicateHandoff.pairs.length} 對候選，距離來自 {duplicateHandoff.method === "phash" ? "dHash" : "embedding"}{duplicateHandoff.cross_split_only ? "，只包含跨 split 配對" : ""}。</p></div><strong>人工判斷 · 不會自動刪除影像</strong></div>
            {duplicateHandoff.instructions && <p className="handoff-review-instructions">{duplicateHandoff.instructions}</p>}
            <p className="handoff-review-instructions" data-testid="handoff-review-classification-guidance">請為每張圖片選擇整張圖片分類（例如 keep／drop）；分類會保存到 LV 可讀回的結果檔。這只記錄人工決定，不會刪除來源影像。</p>
            <div className="handoff-review-pairs">{duplicateHandoff.pairs.map((pair, index) => <article className="handoff-review-pair" data-testid="handoff-review-pair" key={`${pair.left_item_id}-${pair.right_item_id}-${index}`}>
              <button type="button" onClick={() => void chooseItem(pair.left_item_id)} disabled={busy || (analysisSlice !== null && !analysisSlice.has(pair.left_item_id))} data-testid="handoff-pair-left"><strong>{pair.left_filename}</strong><small>{pair.left_split || "未指定 split"}</small></button>
              <span className="handoff-review-distance">{duplicateHandoff.method === "phash" ? `Hamming ${Math.round(pair.distance)}` : `cosine ${pair.distance.toFixed(4)}`}</span>
              <button type="button" onClick={() => void chooseItem(pair.right_item_id)} disabled={busy || (analysisSlice !== null && !analysisSlice.has(pair.right_item_id))} data-testid="handoff-pair-right"><strong>{pair.right_filename}</strong><small>{pair.right_split || "未指定 split"}</small></button>
            </article>)}</div>
          </section>}
          {linkedIwiscTask && <section className={`linked-iwisc-task ${linkedTaskCompleted ? "completed" : ""}`} aria-label="iWISC 任務狀態">
            <div className="linked-iwisc-summary"><span className="task-status-icon">{linkedTaskCompleted ? "✓" : "↗"}</span><div><strong>iWISC 任務 {linkedIwiscTask.ant_id}</strong><small>{linkedTaskCompleted ? `已在本機完成 · 回傳狀態：${linkedIwiscTask.delivery_status || "unknown"}` : "標注內容會保存到此任務紀錄"}</small>{linkedTaskCompleted && linkedIwiscTask.new_classification && <small>任務最終分類 {linkedIwiscTask.new_classification}</small>}</div></div>
            {linkedTaskCompleted ? <p className="linked-iwisc-message">{linkedIwiscTask.delivery_status === "unsupported" ? "外部結果回傳尚未支援；請使用匯出功能保留結果副本。" : linkedIwiscTask.delivery_status === "error" ? "本機任務已完成，但外部結果回傳失敗。" : "此任務已完成，不能再修改標注。"}</p> : <form className="linked-iwisc-complete" onSubmit={completeLinkedIwiscTask}>
              <label>作業員工號<input aria-label="完成任務作業員工號" value={iwiscWorkerId} onChange={(event) => setIwiscWorkerId(event.target.value)} placeholder="user001" required /></label>
              <label>任務最終分類結果（選填）<input list="iwisc-final-class-options" maxLength={128} value={iwiscFinalLabel} onChange={(event) => setIwiscFinalClass({ taskId: linkedIwiscTask.task_id, label: event.target.value })} placeholder="OK / NG / 待確認" /></label>
              <datalist id="iwisc-final-class-options"><option value="OK" /><option value="NG" /><option value="待確認" /></datalist>
              <button className="primary-button" type="submit" disabled={busy || !iwiscWorkerId.trim()}>保存並完成任務 <span>→</span></button>
            </form>}
          </section>}
          {!manifestId ? <div className="empty-state"><span>▦</span><h2>先建立或選擇資料集</h2><p>到「資料集」加入本機影像資料夾。</p><button className="primary-button" onClick={() => changeStage("data")} type="button">前往資料集 <span>→</span></button></div> : <>
            {stage === "review" && <ReviewProgress total={analysisSlice ? scopedItems.length : imageCount} pending={pendingInScope} approved={approvedInScope} rejected={rejectedInScope} filter={statusFilter} busy={busy} onFilter={selectReviewScope} />}

            <div id="annotation-workbench" data-layout={stage === "workspace" ? workbenchLayout : undefined}
              className={`workbench-grid${stage === "review" ? reviewGallery ? " review-workbench gallery-layout" : " review-workbench" : canvasFocus ? " canvas-focus" : ""}`}>
              <aside id={stage === "workspace" ? "annotation-image-queue" : undefined} className="item-sidebar card" ref={itemSidebar} hidden={!queueOpen} aria-label={stage === "review" ? "審核佇列篩選" : "影像佇列"} tabIndex={-1}>
                <div className="item-sidebar-header"><div><h2>{stage === "review" ? "審核清單" : "影像清單"}</h2><span aria-live="polite">{filteredItems.length} 張符合條件</span></div>
                  <div className="queue-header-actions">
                    {search && <button className="icon-button" onClick={() => { setSearch(""); setPage(0); }} aria-label="清除搜尋" type="button">×</button>}
                    {stage === "workspace" && currentItem && <button className="quiet-button annotation-queue-return" onClick={jumpToCanvas} type="button">回到畫布</button>}
                  </div>
                </div>
                <label className="search-box"><span aria-hidden="true">⌕</span><input ref={searchInput} value={search} onChange={(event) => { setSearch(event.target.value); setPage(0); }} placeholder="搜尋檔名或資料夾…" aria-label="搜尋影像名稱或資料夾" aria-keyshortcuts={shortcuts.aria("findImage")} /><kbd aria-hidden="true">{shortcuts.label("findImage")}</kbd></label>
                {stage==="workspace" && manifestId && <SampleQueues key={"samples-"+manifestId} manifest={manifestId}
                  items={allItems} selected={selectedId} active={sample} onApply={applySample}/>}
                {stage === "workspace" ? <StudioFiltersPanel key={manifestId} manifestId={manifestId} ready={confidenceReady} rememberActive={!sample && !analysisSlice && !assignedLvHandoff && workspace?.manifest_id === manifestId}
                  open={filtersOpen} onOpen={setFiltersOpen} labels={reviewLabels} classes={availableClasses}
                  items={baseFilteredItems} explore={!sample && studioMode === "explore"}
                  filters={{ status: statusFilter, classification: classificationFilter, label: labelFilter, confidence: sample ? DEFAULT_CONFIDENCE : confidenceSettings }}
                  setFilters={next => {
                    setPage(0); setStatusFilter(next.status); setClassificationFilter(next.classification); setLabelFilter(next.label);
                    if (next.confidence !== confidenceSettings) updateConfidence(next.confidence);
                  }}>
                  {queueFilters}
                  <div className="secondary-filters"><select aria-label="分類篩選" value={classificationFilter} onChange={(event) => { setClassificationFilter(event.target.value); setPage(0); }}><option value="all">全部分類</option><option value="unclassified">未分類</option>{availableClasses.map((label) => <option key={label}>{label}</option>)}</select></div>
                  {!sample && <ConfidenceFilter {...confidenceSettings} disabled={!confidenceReady} {...confidenceResults}
                    rangeMin={confidenceSettings.rangeMin ?? 40} rangeMax={confidenceSettings.rangeMax ?? 60}
                    onModeChange={(mode) => updateConfidence({ mode, ...(mode === "percentile" ? { sortLowest: true } : {}) })}
                    onPercentileChange={(percentile) => updateConfidence({ percentile })}
                    onThresholdChange={(threshold) => updateConfidence({ threshold })}
                    onRangeChange={(rangeMin, rangeMax) => updateConfidence({ rangeMin, rangeMax })}
                    onSortLowestChange={(sortLowest) => updateConfidence({ sortLowest })} />}
                </StudioFiltersPanel> : <>{queueFilters}<div className="secondary-filters"><select aria-label="標籤篩選" value={labelFilter} onChange={(event) => { setLabelFilter(event.target.value); setPage(0); }}><option value="all">全部標籤</option>{reviewLabels.map((label) => <option key={label}>{label}</option>)}</select>
                  <select aria-label="物件標注篩選" value={reviewObjectFilter} onChange={(event) => { setReviewObjectFilter(event.target.value); setPage(0); }}>
                    <option value="all">全部標注狀態</option><option value="with-objects">有物件標注</option><option value="without-objects">無物件標注</option>
                  </select>
                  <select aria-label="分類篩選" value={classificationFilter} onChange={(event) => { setClassificationFilter(event.target.value); setPage(0); }}>
                    <option value="all">全部分類</option><option value="__any-classified">已分類（任一類別）</option><option value="unclassified">未分類</option>{availableClasses.map((label) => <option key={label}>{label}</option>)}
                  </select>
                </div></>}
                {stage === "workspace" && <button className="quiet-button queue-page-ai" type="button" aria-label="本頁 AI 預標注"
                  disabled={busy || linkedTaskCompleted || !visibleItems.length}
                  onClick={() => previewQueue({ scope: "page", itemIds: visibleItems.map((item) => item.item_id) })}>
                  本頁 AI 預標注<span aria-hidden="true">{visibleItems.length} 張</span>
                </button>}
                {!(stage === "review" && reviewGallery) && <div className="item-list" aria-label="影像清單">{visibleItems.map((item) => {
                  const rowNameId = `queue-image-${encodeURIComponent(item.item_id)}`;
                  const rowDescription = item.relative_folder ? `${rowNameId}-folder ${rowNameId}` : rowNameId;
                  const toolName = TOOL_NAMES[tool] ?? "標注工具";
                  const filename = Array.from(item.name);
                  const confidence = summarizeConfidence(item, confidenceSettings.threshold, confidenceSettings.rangeMin, confidenceSettings.rangeMax, labelFilter);
                  const match=sampleMatches.get(item.item_id);
                  const displayedScore = confidenceSettings.mode === "range" ? confidence.rangeMinimum : confidence.minimum;
                  return <div className="item-entry" key={item.item_id}>
                    <button className={`item-row ${item.item_id === selectedId ? "selected" : ""}`} aria-current={item.item_id === selectedId ? "true" : undefined} onClick={() => {
                      const fromDrawer = stage === "workspace" && compact;
                      chooseItem(item.item_id, fromDrawer ? "canvas" : undefined);
                    }} disabled={busy} type="button">
                      <ItemThumbnail key={`${manifestId}:${item.item_id}:${thumbnailRevision}`} manifestId={manifestId} itemId={item.item_id} annotated={item.has_annotation}
                        comparison={stage === "workspace" && workbenchLayout !== "image" ? item : undefined} />
                      <span className="item-meta">
                        <strong className="queue-filename" id={rowNameId} title={item.name}>
                          {filename.length <= 10 ? item.name : <>
                            <span className="visually-hidden">{item.name}</span>
                            <span className="queue-filename-prefix" aria-hidden="true">{filename.slice(0, -10).join("")}</span>
                            <span className="queue-filename-suffix" aria-hidden="true">{filename.slice(-10).join("")}</span>
                          </>}
                        </strong>
                        {item.relative_folder && <small className="item-relative-folder" id={`${rowNameId}-folder`} title={item.relative_folder}>{item.relative_folder}/</small>}
                        <small>{item.shape_count ?? 0} 個圖形{item.classification ? ` · ${item.classification}` : ""}</small>
                        {match && <small className="queue-confidence" title={queueReason(match)}>{queueReason(match)}</small>}
                        {!sample && stage === "workspace" && displayedScore !== null && <small className="queue-confidence">
                          {confidenceSettings.mode === "range" ? "區間最低" : "最低分"} {new Intl.NumberFormat("zh-TW", { maximumFractionDigits: 2 }).format(displayedScore * 100)}%
                          {confidenceSettings.mode === "threshold" && confidence.lowObjects > 0 ? ` · ${confidence.lowObjects} 個低分物件` : ""}
                          {confidenceSettings.mode === "range" && confidence.rangeObjects > 0 ? ` · ${confidence.rangeObjects} 個區間物件` : ""}
                        </small>}
                        {!sample && stage === "workspace" && confidence.minimum === null && <small className="queue-confidence">無物件分數</small>}
                      </span><span className={`review-chip ${item.review_status ?? "pending"}`}>{item.review_negative ? "負樣本" : stage === "review" ? REVIEW_STATUS_LABELS[item.review_status ?? "pending"] : item.review_status === "approved" ? "已核准" : item.review_status === "rejected" ? "已退回" : item.has_annotation ? "已標注" : "待標注"}</span>
                    </button>
                    {stage === "workspace" && <div className="item-entry-actions">
                      <button className="item-native-open" aria-label={`在 ${toolName} 開啟`} aria-describedby={rowDescription} title={`在 ${toolName} 開啟 ${imageDisplayName(item)}`}
                        disabled={busy || linkedTaskCompleted} onClick={() => void launchTool(item.item_id)} type="button"><span aria-hidden="true">↗</span></button>
                      <button className="item-ai-preview" aria-label="AI 預標注" aria-describedby={rowDescription} title={`AI 預標注 ${imageDisplayName(item)}`}
                        disabled={busy || linkedTaskCompleted} onClick={() => previewQueue({ scope: "single", itemIds: [item.item_id] })} type="button"><span aria-hidden="true">AI</span></button>
                    </div>}
                  </div>;
                })}{visibleItems.length === 0 && <div className="list-empty"><span>⌕</span><p>沒有符合條件的影像</p><button className="text-action" onClick={() => clearFilters()} type="button">清除全部篩選</button></div>}</div>}
                <div className="pagination"><button disabled={listPage === 0} onClick={() => setPage(listPage - 1)} aria-label="上一頁" type="button">‹</button><span>{listPage + 1} / {pageCount}</span><button disabled={listPage >= pageCount - 1} onClick={() => setPage(listPage + 1)} aria-label="下一頁" type="button">›</button></div>
              </aside>

              {stage === "review" && reviewGallery ? <div className="gallery-content">
                <ReviewGallery manifestId={manifestId} items={visibleItems} selectedId={selectedId}
                  thumbnailRevision={thumbnailRevision} busy={busy} readOnly={linkedTaskCompleted}
                  onSelect={openGalleryDetail} onReview={(itemId, status) => void updateReview(status, false, itemId)}
                  renderDetail={(showOverlay, setShowOverlay) => galleryDetail && <ReviewGalleryDetail key={galleryDetail.item_id} item={galleryDetail}
                    annotation={selectedDetailReady ? detail?.annotation : undefined} imageUrl={selectedDetailReady ? imageUrl : ""}
                    showOverlay={showOverlay} onShowOverlay={setShowOverlay} note={selectedDetailReady ? reviewComment : ""} busy={busy}
                    loading={!selectedDetailReady && !error} canReview={reviewReady && !busy}
                    canLaunch={selectedDetailReady && !busy && !linkedTaskCompleted}
                    notice={notice} error={error} onNoteChange={changeReviewNote} onReview={(status) => void updateReview(status, false, selectedId)}
                    onRefresh={refreshGalleryDetail} onLaunch={() => void launchTool(selectedId, "x-anylabeling")}
                    onOpenEditor={() => {
                      changeReviewLayout(false);
                      requestAnimationFrame(() => jumpToCanvas());
                    }} onClose={() => setReviewGalleryTarget(null)} />} />
                <div className="review-attestation"><label className="checkbox-row"><input type="checkbox" checked={reviewConfirmed} onChange={(event) => markReviewConfirmed(event.target.checked)} /><span>我已完成必要抽查與異常處理</span></label><p>審核決策變更後需重新確認。</p></div>
              </div> : <>
              <section className="editor-column" ref={editorColumn}>
                {currentItem && imageFailed ? <div className="empty-canvas">
                  <p>{currentItem.name} 無法載入</p>
                  <button type="button" className="secondary-button" disabled={busy}
                    onClick={() => { setError(""); setImageReload((current) => current + 1); }}>重新載入影像</button>
                </div> : currentItem && detail && detail.item.item_id === selectedId ? <>
                  <div className="image-header">
                    <div className="image-heading-info"><div className="crumbs" title={imageDisplayName(currentItem)}>{currentItem.relative_folder && <span className="image-folder">{currentItem.relative_folder}/</span>}<strong>{currentItem.name}</strong></div><div className="image-meta"><span>{detail.item.width ?? currentItem.width ?? "—"} × {detail.item.height ?? currentItem.height ?? "—"} px</span><span>{detail.annotation.shapes.length} 個圖形</span><span className={`save-state ${dirty || detail.annotation_read_only_reason ? "unsaved" : ""}`} aria-live="polite" title={detail.annotation_read_only_reason}>{imageLoading ? "載入中…" : detail.annotation_read_only_reason ? "唯讀" : annotationSaveInFlight.current ? "保存中…" : dirty ? "尚未儲存" : "已同步"}</span></div></div>
                    <div className="image-header-actions">
                      <div className="image-navigator" role="group" aria-label="切換影像">
                        <button className="quiet-button" aria-label="上一張影像" aria-keyshortcuts={stage === "workspace" ? shortcuts.aria("previousImage") : undefined} title={stage === "workspace" ? `上一張 · ${shortcuts.label("previousImage")}` : "上一張"} disabled={busy || !previousItem}
                          onClick={() => chooseItem(previousItem?.item_id ?? "", "canvas")} type="button">‹{stage === "workspace" && <kbd aria-hidden="true">{shortcuts.label("previousImage")}</kbd>}</button>
                        <span aria-live="polite" title={selectedQueueIndex < 0 ? "目前圖片不在篩選結果中" : undefined}>
                          {selectedQueueIndex < 0 ? "篩選之外" : `${selectedQueueIndex + 1} / ${filteredItems.length}`}
                        </span>
                        <button className="quiet-button" aria-label="下一張影像" aria-keyshortcuts={stage === "workspace" ? shortcuts.aria("nextImage") : undefined} title={stage === "workspace" ? `${dirty ? "保存後開啟下一張" : "下一張"} · ${shortcuts.label("nextImage")}\n下一張待標注 · ${shortcuts.label("nextPending")}` : "下一張"} disabled={busy || !nextItem}
                          onClick={() => chooseItem(nextItem?.item_id ?? "", "canvas")} type="button">{stage === "workspace" && <kbd aria-hidden="true">{shortcuts.label("nextImage")}</kbd>}›</button>
                      </div>
                      {stage === "workspace" && selectedQueueIndex < 0 && filteredItems.length > 0 &&
                        <button className="secondary-button compact-button" type="button" aria-label="前往首張符合影像"
                          disabled={busy} onClick={() => chooseItem(filteredItems[0].item_id, "canvas")}>前往首張</button>}
                      {stage === "workspace" ? <ImageTools toolName={TOOL_NAMES[tool] ?? tool}
                        disabled={busy || linkedTaskCompleted} onLaunch={() => void launchTool()}
                        onSegment={segmentationAvailable ? () => void sendToSegmentation() : undefined}
                        segmentationReason={segmentationReason} segmentationActive={segmentationActive}
                        onImport={isNativeAppHost() ? () => cvReportPicker.current?.click() : undefined}
                        onReturn={() => editorColumn.current?.querySelector("canvas")?.focus({ preventScroll: true })} />
                        : <button className="quiet-button external-image-action" aria-label={`外部工具 · ${TOOL_NAMES[tool] ?? tool} 開啟目前影像`} onClick={() => void launchTool()} disabled={busy || linkedTaskCompleted} type="button">↗ {TOOL_NAMES[tool] ?? "外部工具"}</button>}
                      {selectedDetailReady && detail && workspace?.folder_access !== "renew" &&
                        <AnnotationRecovery key={[manifestId,selectedId,workspace?.folder_access].join(":")} manifestId={manifestId} itemId={selectedId}
                          detail={detail} dirty={dirty} blocked={busy || annotationReadOnly || segmentationActive || !!saveConflict || !!canvasHandoffBlock}
                          onRestore={(annotation) => {
                            annotationEditRevision.current += 1;
                            autoSaveFailedRevision.current = -1;
                            setDetail(current => current ? { ...current, annotation } : current);
                            setCanvasRevision(v => v + 1);
                            setModelOverlay(null);
                            setDirty(true);
                            setNotice("已還原至畫布。");
                          }} />}
                      {viewer ? <button type="button" className="primary-button compact-button"
                        disabled={busy || !selectedDetailReady || annotationReadOnly || !!saveConflict || segmentationActive}
                        aria-keyshortcuts="Meta+S Control+S" onClick={saveFromEditor}>
                        {viewer.saving ? "正在返回…" : "儲存並返回 Viewer　⌘S"}
                      </button> : <>
                      <label className="checkbox-row annotation-auto-save" title="停止修改約 1 秒後自動保存標註">
                        <input type="checkbox" checked={annotationAutoSave} disabled={busy || savingAutoSavePreference}
                          onChange={(event) => void changeAnnotationAutoSave(event.target.checked)} />
                        <span>自動保存</span>
                      </label>
                      <button className={stage === "workspace" && nextItem ? "quiet-button save-only" : "primary-button compact-button"} {...shortcuts.button("save", "保存標注")} onClick={saveFromEditor} disabled={(!dirty && !assignedLvHandoff) || busy || annotationReadOnly || !selectedDetailReady} type="button" aria-label={assignedLvHandoff ? "保存並返回 LV" : "保存標注"}>{assignedLvHandoff ? (dirty ? "保存並返回 LV" : "返回 LV") : <>保存<span className="save-long">標注</span></>}</button>
                      </>}
                      {stage === "workspace" && nextItem && <button className="primary-button flow-next" type="button"
                        aria-keyshortcuts="Enter" title="保存並開啟下一張 · Enter"
                        disabled={busy || !selectedDetailReady || !!saveConflict || annotationReadOnly || segmentationActive || !!currentModelOverlay?.review}
                        aria-label="保存並下一張" onClick={saveAndAdvance}>保存<span className="save-long">並下一張</span><span className="save-short">換圖</span> <kbd aria-hidden="true">↵</kbd></button>}
                    </div>
                  </div>
                  {imageUrl ? <AnnotationCanvas fast={fast} automatic={currentModelOverlay?.automatic}
                    onQuickWork={action=>{
                      if(dirty||workBlocked)setNotice("請先完成並保存目前編輯。");
                      else if(action==="confirm_negative"&&workState!=="unlabeled")setNotice("只有未標註的影像可以直接判定為正常。");
                      else if(workState==="excluded"||workState==="verified")setNotice("請先解除已排除或已核驗狀態。");
                      else void decideWork(action,true);
                    }}
                    onFastModel={()=>{setCanvasFocus(false);showPanel("inspector",true);setInspector("model");}}
                    onQuickNext={forward=>{const item=forward?nextItem:previousItem;if(item&&!busy)chooseItem(item.item_id,"canvas");}}
                    sam={samConnection()} key={`${selectedId}-${canvasRevision}`} itemKey={selectedId} imageUrl={imageUrl} imageSize={detail.item} annotation={detail.annotation} labels={canvasLabels} studio={stage === "workspace"}
                    displayRecipe={stage === "workspace" && !previewPaused && displayRecipe?.manifest === manifestId
                      ? {...displayRecipe,revision:detail.image_revision,access:extensionAccess} : undefined}
                    onOpenEnhancements={stage === "workspace" ? () => {
                      setCanvasFocus(false);
                      showPanel("inspector", true);
                      setInspector("settings");
                      if (recipePanel.current) recipePanel.current.open = true;
                      requestAnimationFrame(() => recipePanel.current?.querySelector("summary")?.focus());
                    } : undefined}
                    studioMode={studioMode} region={region?.item === selectedId ? region.bounds : null}
                    onRegion={stage === "workspace" ? bounds => {
                      setRegion(bounds ? { item: selectedId, bounds } : null);
                      if (bounds) {
                        setCanvasFocus(false); showPanel("inspector", true); setInspector("model");
                      }
                    } : undefined}
                    onPreviewImage={stage === "workspace" && !annotationReadOnly
                      ? () => previewQueue({ scope: "single", itemIds: [selectedId] }) : undefined}
                    onSegment={stage === "workspace" && segmentationAvailable ? () => void sendToSegmentation() : undefined}
                    segmentBlock={segmentationActive ? "Segmentation 編修中，請先儲存並返回或取消交接。" : segmentationReason || (busy ? "處理中" : "")}
                    clipboard={stage === "workspace" ? { manifestId, revision: detail.revision, snapshot: vectorSnapshot,
                      onCopy: copySelectedObjects, blocked: !!saveConflict || !!savingInPlace } : undefined}
                    shortcuts={shortcuts} classificationCount={workspace?.classification_labels.length} onGestureChange={setGestureActive}
                    lockedLabels={lockedLabels} onLockedLabelsChange={setLockedLabels}
                    qualityFocus={qualityFocus?.item===selectedId ? qualityFocus : undefined}
                    onDocumentOrderChange={setCanvasShapeIds} onSelectionChange={setShapeSelection}
                    onHandoffBlockChange={setCanvasHandoffBlock}
                    objectListTarget={stage === "workspace" && !canvasFocus ? objectListTarget : undefined}
                    initialView={position.currentView(manifestId, selectedId)}
                    initialShapeIndex={returnedObject.current?.manifest === manifestId && returnedObject.current.item === selectedId
                      ? returnedObject.current.index : viewer?.annotation.shapes.length ? 0 : undefined}
                    onViewChange={(view, label) => {
                      if (stage === "workspace" && selectedDetailReady) {
                        position.remember({ manifest_id: manifestId, item_id: selectedId, label, ...view });
                      }
                    }}
                    initialLabel={activeClassByManifest.current.get(manifestId)} onActiveLabelChange={(label) => activeClassByManifest.current.set(manifestId, label)}
                    takeInitialFocus={() => {
                      const request = resumeCanvasFor.current;
                      if (stage !== "workspace" || request?.itemId !== selectedId) return false;
                      resumeCanvasFor.current = null;
                      // A slow response must not steal focus from a newly opened search or dialog.
                      const active = document.activeElement;
                      return !document.querySelector("dialog[open]") && (active === document.body ||
                        active === request.from || (compact && active === panels.queueToggle.current));
                    }}
                    heatmap={currentModelOverlay?.heatmap ? {manifest:manifestId,preview:currentModelOverlay.heatmap} : undefined}
                    suggestionShapes={currentModelOverlay?.shapes}
                    suggestionReview={inspector==="model" ? currentModelOverlay?.review : undefined} suggestionDemo={currentModelOverlay?.demo} readOnly={annotationReadOnly} interactionLocked={blockingOperation}
                    readOnlyMessage={detail.annotation_read_only_reason ?? (blockingOperation && !linkedTaskCompleted ? "正在處理，請稍候。" : undefined)}
                    onChange={(annotation) => {
                      annotationEditRevision.current += 1;
                      autoSaveFailedRevision.current = -1;
                      setDetail((current) => current ? { ...current, annotation } : current);
                      setDirty(true);
                    }} /> : <div className="empty-canvas" role="status">正在載入影像…</div>}
                </> : <div className="empty-canvas"><span aria-hidden="true">▧</span><p>{imageLoading && currentItem ? "正在載入影像…" : scopedItems.length ? "選擇一張影像以開始" : analysisSlice ? "切片中沒有可用影像" : "這個資料集目前沒有可用圖片"}</p></div>}
              </section>

              <aside id={stage === "workspace" ? "annotation-inspector" : undefined} ref={panels.inspector} hidden={!inspectorOpen}
                className={`inspector-column${stage === "workspace" ? " card annotation-inspector" : ""}`} aria-label={stage === "workspace" ? "標注檢查器" : "審核設定"}>
                {stage === "workspace" ? <>
                  <div className="annotation-inspector-tabs" role="tablist" aria-label="檢查器分頁" onKeyDown={(event) => {
                    const index = INSPECTOR_TABS.findIndex((tab) => tab.id === inspector);
                    const offset = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
                    const count = INSPECTOR_TABS.length;
                    const next = event.key === "Home" ? 0 : event.key === "End" ? count - 1 : offset ? (index + offset + count) % count : -1;
                    if (next < 0) return;
                    event.preventDefault();
                    setInspector(INSPECTOR_TABS[next].id);
                    event.currentTarget.querySelectorAll<HTMLButtonElement>("[role=tab]")[next]?.focus();
                  }}>
                    {INSPECTOR_TABS.map(({ id, label }) => <button key={id} type="button" role="tab" id={`inspector-tab-${id}`}
                      aria-selected={inspector === id} aria-controls={`inspector-panel-${id}`} tabIndex={inspector === id ? 0 : -1} onClick={() => setInspector(id)}>
                      {label}{id === "model" && Boolean(currentModelOverlay?.shapes.length) && <span className="inspector-model-indicator" aria-hidden="true" />}
                    </button>)}
                  </div>
                  <div className="annotation-inspector-panel" id="inspector-panel-objects" role="tabpanel" aria-labelledby="inspector-tab-objects" hidden={inspector !== "objects"}>
                    {isNativeAppHost() && <CvReviewImport key={manifestId} pickerRef={cvReportPicker} item={currentItem}
                      items={allItems} shapes={selectedDetailReady && detail ? detail.annotation.shapes : []} imageUrl={imageUrl}
                      onQueue={selectedDetailReady && detail && !dirty && !annotationReadOnly && !busy ? note => {
                        void updateProject({action:"task",manifest:manifestId,item:selectedId,origin:"CV Image Viewer",
                          image_version:detail.image_revision,note}).then(()=>projects.refresh())
                          .then(()=>setNotice("已加入專案待辦。")).catch(e=>setError(shortError(e)));
                      } : undefined}
                      onReveal={() => {
                        setCanvasFocus(false);
                        if (!inspectorOpen) showPanel("inspector", true);
                        setInspector("objects");
                      }} />}
                    {workState && detail && <div role="group" aria-label="工作狀態" className="work-decision">
                      <strong>{WORK_STATES[workState]}</strong>
                      {workState === "unlabeled" && <button type="button" disabled={workBlocked} onClick={() => void decideWork("confirm_negative")}>確認正常</button>}
                      {canVerify && <button type="button" disabled={workBlocked} title={`核驗目前影像。按 ${shortcuts.label("verifyAndAdvance")} 核驗並開啟下一張`}
                        onClick={() => void decideWork("verify")}>核驗</button>}
                      {workState === "excluded" && <button type="button" disabled={workBlocked} onClick={() => void decideWork("reset")}>重設判定</button>}
                      {detail.item.work_reason && <span>{detail.item.work_reason}</span>}
                      {workState !== "excluded" && <details>
                        <summary>更多判定</summary>
                        <input aria-label="判定原因" placeholder="原因（排除時必填）" maxLength={4000} value={reviewComment}
                          disabled={workBlocked} onChange={(event) => changeReviewNote(event.target.value)} />
                        <button type="button" disabled={workBlocked} onClick={() => void decideWork("flag")}>標為待確認</button>
                        <button type="button" disabled={workBlocked || !reviewComment.trim()} onClick={() => void decideWork("exclude")}>排除影像</button>
                        {workState !== "unlabeled" && workState !== "labeled" && <button type="button" disabled={workBlocked} onClick={() => void decideWork("reset")}>重設判定</button>}
                        {reviewDrafts.current.has(reviewDraftKey) && <button type="button" disabled={busy} onClick={() => changeReviewNote(detail.item.review_comment ?? "")}>放棄原因草稿</button>}
                      </details>}
                    </div>}
                    {selectedDetailReady && !canvasLabels.length && !dirty && !annotationReadOnly && !workspace?.annotated &&
                      <div className="first-label-tip">目前可用預設類別 object。
                        <button type="button" className="text-action" disabled={busy}
                          onClick={()=>changeStage("data","labels")}>設定自己的類別 →</button>
                      </div>}
                    <div className="annotation-inspector-objects" ref={setObjectListTarget} />
                    {selectedDetailReady && (shapeSelection || vectorSnapshot || copyError) && <div className="vector-copy-actions">
                      {shapeSelection && <button type="button" className="quiet-button" aria-label="複製選取物件"
                        title="複製到目前工作區，切換資料夾時清除" disabled={copyBlocked}
                        onClick={copySelectedObjects}>複製 {shapeSelection.ids.size} 個</button>}
                      {vectorSnapshot && <span role="status" aria-label="跨圖剪貼內容">
                        已複製 {vectorSnapshot.shapes.length} 個 · {vectorSnapshot.width} × {vectorSnapshot.height} px
                      </span>}
                      {copyError && <span role="alert">{copyError}</span>}
                    </div>}
                    {!selectedDetailReady && <p className="inspector-empty">選擇影像後檢視物件。</p>}
                    <section className="inspector-card classification-card" ref={classificationCard} aria-labelledby="classification-title" tabIndex={0}>
                      <div className="inspector-title"><h2 id="classification-title">影像分類</h2>{Boolean(workspace?.classification_labels.length) && <span title="在畫布上按 Shift 加數字鍵可分類整張影像。聚焦此區時也可直接按數字鍵。">{shortcuts.label("classify", workspace?.classification_labels.length)}</span>}</div>
                      <label className="field-label"><span className="visually-hidden">分類結果</span><select value={classification} onChange={(event) => void saveClassification(event.target.value)} disabled={!selectedDetailReady || busy || linkedTaskCompleted}><option value="">尚未分類</option>{(workspace?.classification_labels ?? []).map((label) => <option key={label}>{label}</option>)}{classification && !workspace?.classification_labels.includes(classification) && <option>{classification}</option>}</select></label>
                      <div className="quick-labels">{(workspace?.classification_labels ?? []).slice(0, 9).map((label, index) => <button className={classification === label ? "active" : ""} key={label} onClick={() => void saveClassification(label)} title={`Shift+${index + 1} 分類整張影像`} aria-keyshortcuts={shortcuts.aria("classify", { digit: index + 1 })} disabled={!selectedDetailReady || busy || linkedTaskCompleted} type="button">{label}<kbd aria-hidden="true">{index + 1}</kbd></button>)}</div>
                      {Boolean(workspace?.classification_labels.length) && <label className="checkbox-row classification-advance"><input type="checkbox" checked={classificationAutoAdvance} disabled={busy || linkedTaskCompleted} onChange={(event) => {
                        setClassificationAutoAdvance(event.target.checked);
                        preferences.setItem(CLASSIFICATION_ADVANCE_KEY, String(event.target.checked));
                      }} /><span>分類後開啟下一張</span></label>}
                    </section>
                  </div>
                  <div className="annotation-inspector-panel" id="inspector-panel-model" role="tabpanel" aria-labelledby="inspector-tab-model" hidden={inspector !== "model"}>
                  <AnnotationAssistant key={"assistant-"+manifestId} active={inspector === "model"} manifest={manifestId}
                    selected={selectedId} detail={selectedDetailReady ? detail : null} items={filteredItems} lockedLabels={lockedLabels}
                    selectedIndex={canvasShapeIds.findIndex(id => id === shapeSelection?.id)}
                    blocked={busy || dirty || annotationReadOnly || !!saveConflict || !selectedDetailReady || segmentationActive || !!canvasHandoffBlock}
                    setBusy={active => setOperation(active ? "processing" : null)}
                    onApplied={async () => { markReviewConfirmed(false); await refreshWorkspace(); }}
                    navigate={chooseItem} onYolo={() => previewQueue({scope:"single",itemIds:[selectedId]})} />
                  <ModelPanel fast={fast} paused={lab} pipeline={pipeline} key={manifestId} openExtensions={openExtensions} reviewRange={[confidenceSettings.rangeMin ?? 40, confidenceSettings.rangeMax ?? 60]} documentVersion={selectedDetailReady ? JSON.stringify([detail?.image_revision,detail?.revision,detail?.work_revision]) : ""} access={extensionAccess} recipes={recipeList?.id===manifestId ? recipeList.rows : []} onRecipes={onRecipes} region={region?.item === selectedId ? region.bounds : null}
                    lockedLabels={lockedLabels} manifestId={manifestId} selectedId={selectedDetailReady ? selectedId : ""} items={filteredItems} datasetItems={allItems} labels={workspace?.labels ?? []} classificationLabels={workspace?.classification_labels ?? []}
                    busy={busy || workspace?.manifest_id !== manifestId} dirty={dirty} readOnly={annotationReadOnly} setBusy={(active) => setOperation(active ? "processing" : null)}
                    queuePreviewRequest={queuePreviewRequest?.manifestId === manifestId ? queuePreviewRequest : null}
                    onQueuePreviewHandled={() => setQueuePreviewRequest(null)}
                    onApplied={async () => { markReviewConfirmed(false); await refreshWorkspace(); }} onSelectItem={(itemId) => void chooseItem(itemId)} onOverlayChange={setModelOverlay} />
                  </div>
                  <div className="annotation-inspector-panel" id="inspector-panel-settings" role="tabpanel" aria-labelledby="inspector-tab-settings" hidden={inspector !== "settings"}>
                  {manifestId && <details key={"quality-"+manifestId} className="inspector-card recipe-panel">
                    <summary>品質檢查</summary>
                    <QualityPanel manifest={manifestId} items={filteredItems} selected={selectedId}
                      version={selectedDetailReady && canvasReady ? detail?.work_revision : undefined} shapeIds={canvasShapeIds}
                      access={extensionAccess} blocked={dirty || gestureActive || busy || !selectedDetailReady}
                      flagBlocked={workBlocked || workState==="excluded"} navigate={chooseItem} locate={locateQuality}
                      flag={()=>void decideWork("flag")}/>
                  </details>}
                  {manifestId && <details key={manifestId} ref={recipePanel} className="inspector-card recipe-panel">
                    <summary>影像強化</summary>
                    <EnhancementPanel openExtensions={openExtensions} onRecipes={onRecipes} access={extensionAccess} manifestId={manifestId} onDisplay={setDisplayRecipe}
                      previewPaused={previewPaused}
                      target={selectedDetailReady && detail ? {item:selectedId,revision:detail.image_revision,width:detail.item.width,height:detail.item.height} : undefined} />
                  </details>}
                  <details ref={extensionPanel} className="inspector-card recipe-panel" onToggle={e=>setExtensionsOpen(e.currentTarget.open)}>
                    <summary>Python 擴充</summary>
                    {extensionsOpen && <ExtensionPanel access={extensionAccess} onAccess={setExtensionAccess}
                      current={selectedDetailReady && detail && !dirty && !busy ? {
                        manifest:manifestId,item:selectedId,revision:detail.revision
                      } : undefined}/>}
                  </details>
                  <section className="inspector-card settings-mini">
                    <div className="inspector-title"><h2>標注設定</h2></div>
                    <label className="field-label workbench-layout-setting">清單與畫布版面
                      <select value={workbenchLayout} aria-describedby="workbench-layout-note" onChange={(event) => {
                        const next = event.target.value;
                        setWorkbenchLayout(next);
                        preferences.setItem(WORKBENCH_LAYOUT_KEY, next);
                      }}>
                        <option value="image">影像優先</option>
                        <option value="standard">標準（1:2）</option>
                        <option value="balanced">並排（1:1）</option>
                      </select>
                    </label>
                    <p id="workbench-layout-note" className="field-help workbench-layout-note">欄寬比例適用於寬版工作台。標準與並排都可對照縮圖。</p>
                    <label className="checkbox-row"><input type="checkbox" checked={annotationAutoAdvance}
                      onChange={(event) => changeAnnotationAdvance(event.target.checked)} /><span>保存標注後開啟下一張</span></label>
                    <WorkbenchPersonalization metrics={metrics} />
                    <ShortcutSettings bindings={shortcutBindings} onChange={setShortcutBindings} />
                    <ExternalToolControls manifestId={manifestId} tool={tool} sessionRevision={externalToolSessionRevision} onToolChange={(toolId) => { setTool(toolId); setToolExecutable(""); }}
                      executable={toolExecutable} onExecutableChange={setToolExecutable}
                      onChooseExecutable={filePickerHost ? () => void choosePath("tool") : undefined}
                      disabled={busy || dirty || linkedTaskCompleted} onRefresh={refreshExternalAnnotations} />
                    <button className="text-action" onClick={() => changeStage("data", "labels")} disabled={busy} type="button">管理標籤與分類 →</button>
                  </section>
                  </div>
                </> : <section className="card inspector-card review-card"><div className="inspector-title"><span className="inspector-icon amber">✓</span><div><h2>審核決策</h2><p>檢視框選與分類後記錄結果</p></div></div>
                    <div className="review-panel-options">
                      <label className="checkbox-row"><input type="checkbox" checked={reviewAutoAdvance} onChange={(event) => changeReviewAdvance(event.target.checked)} disabled={busy || linkedTaskCompleted} /><span>保存後自動開啟下一張</span></label>
                      <details className="review-shortcuts"><summary>審核快捷鍵</summary><p><kbd>Shift</kbd> + <kbd>A</kbd> 核准，<kbd>Shift</kbd> + <kbd>R</kbd> 退回。連續審核時，「全部狀態」會跳過已審影像。</p></details>
                    </div>
                    {currentItem && <p className="review-current">目前狀態 <strong>{REVIEW_STATUS_LABELS[currentItem.review_status ?? "pending"]}</strong></p>}
                    {dirty && <p className="review-note-draft">請先保存標注，再提交審核決定。</p>}
                    <label className="field-label">審核備註<textarea rows={3} maxLength={4000} value={reviewComment} onChange={(event) => changeReviewNote(event.target.value)} placeholder="輸入需要修正的內容或審核說明…" disabled={!selectedDetailReady || busy || linkedTaskCompleted} /></label>
                    {selectedDetailReady && reviewDrafts.current.has(reviewDraftKey) && <div className="review-draft-actions"><span>備註尚未提交</span><button className="text-action" type="button" disabled={busy} onClick={() => changeReviewNote(detail?.item.review_comment ?? "")}>放棄草稿</button></div>}
                    <div className="review-actions">
                      <button className="reject-button" onClick={() => void updateReview("rejected")} disabled={!reviewReady || busy} aria-keyshortcuts="Shift+R" type="button">退回修正</button>
                      <button className="approve-button" onClick={() => void updateReview("approved")} disabled={!reviewReady || busy} aria-keyshortcuts="Shift+A" type="button"><span aria-hidden="true">✓ </span>核准標注</button>
                    </div>
                    {selectedDetailReady && currentItem?.review_status && currentItem.review_status !== "pending" && <button className="text-action" onClick={() => {
                      if (window.confirm("要清除這張影像的審核狀態與備註嗎？")) void updateReview("pending");
                    }} disabled={!reviewReady || busy} type="button">重設為待審</button>}
                    {lastReview?.manifestId === manifestId && lastReview.itemId !== selectedId && (!analysisSlice || analysisSlice.has(lastReview.itemId)) && <div className="review-return"><button className="text-action" type="button" disabled={busy} onClick={() => chooseItem(lastReview.itemId)}>回到上次審核</button><span>{lastReview.name}</span></div>}
                    {currentItem?.reviewer && <p className="review-attribution">審核者 {currentItem.reviewer}{currentItem.reviewed_at ? ` · ${new Date(currentItem.reviewed_at).toLocaleString("zh-TW")}` : ""}</p>}
                    {selectedDetailReady && detail?.annotation.shapes.length === 0 && <div className="negative-review">
                      {currentItem?.review_negative ? <strong>已審核為負樣本</strong> : <button className="secondary-button" onClick={() => void updateReview("approved", true)} disabled={!reviewReady || busy} type="button">確認為負樣本</button>}
                      <p>確認圖中沒有目標後使用。匯出偵測資料時會保留這張圖片的空標注。</p>
                    </div>}
                    <div className="review-attestation"><label className="checkbox-row"><input type="checkbox" checked={reviewConfirmed} onChange={(event) => markReviewConfirmed(event.target.checked)} /><span>我已完成必要抽查與異常處理</span></label><p>審核決策變更後需重新確認。</p></div>
                  </section>}
              </aside>
              </>}
            </div>
          </>}
        </section>}

        {stage === "export" && <section className="page-section export-page">
          <div className="page-heading"><div><h1>匯出資料</h1><p className="page-description">確認資料範圍，選擇訓練格式與儲存位置。</p></div></div>
          {!manifestId ? <div className="empty-state"><h2>請先建立資料集</h2><button className="primary-button" onClick={() => changeStage("data")} type="button">前往資料集 <span>→</span></button></div> : <div className="export-layout">
            <div className="export-main">
              <section className="card preflight-card" aria-label="匯出前檢查">
                <div className="section-title"><div><h2>匯出前檢查</h2><p>目前資料集：{currentManifest?.name}</p></div>
                  <button className="quiet-button" type="button" disabled={busy || !exportFormats.length} onClick={() => setExportScopeRefresh((value) => value + 1)}>重新檢查</button>
                </div>
                <div className="export-scope-controls">
                  <label className="field-label">匯出對象<select value={exportApprovedOnly ? "approved" : "all"} disabled={busy}
                    onChange={(event) => {
                      setExportScope(null);
                      setExportResult(null);
                      setAllowPartial(false);
                      checkedExportRevision.current = "";
                      setExportApprovedOnly(event.target.value === "approved");
                    }}>
                    <option value="all">整個資料集</option>
                    <option value="approved">只匯出已核准影像</option>
                  </select></label>
                  <label className="field-label">匯出規則<select value={exportPolicy} disabled={busy}
                    onChange={(event) => {
                      setExportScope(null);
                      setAllowPartial(false);
                      checkedExportRevision.current = "";
                      setExportPolicy(event.target.value === "qualified" ? "qualified" : "streamlit");
                    }}>
                    <option value="streamlit">Streamlit 相容</option>
                    <option value="qualified">僅匯出符合格式的影像</option>
                  </select></label>
                </div>
                {!exportFormats.length ? <p role="status">請先選擇至少一種匯出格式。</p> : exportScopeError
                  ? <p className="inline-warning" role="alert">{exportScopeError} 請重新檢查。</p>
                  : !exportScope ? <p role="status">正在檢查匯出範圍…</p>
                  : <>
                    {exportPolicy === "streamlit" && <p className="inline-warning">相容模式可能包含未完成標註或舊版退回的影像。未確認的空圖不算負樣本。</p>}
                    <div className="preflight-grid" role="status">
                      <div className="preflight-metric"><span className="metric-icon blue" aria-hidden="true">▧</span><div><small>{exportApprovedOnly ? "已核准影像" : "總圖片"}</small><strong>{exportScope.total_items}</strong></div></div>
                      <div className="preflight-metric"><span className="metric-icon mint" aria-hidden="true">✓</span><div><small>{exportPolicy === "streamlit" ? "來源範圍" : "符合所選格式"}</small><strong>{exportScope.included_items}</strong></div></div>
                      <div className="preflight-metric"><span className="metric-icon amber" aria-hidden="true">◷</span><div><small>{exportPolicy === "streamlit" ? "待標注" : "未納入"}</small><strong>{exportPolicy === "streamlit" ? exportConfirmationCount : exportScope.excluded_items}</strong></div></div>
                      <div className="preflight-metric"><span className="metric-icon violet" aria-hidden="true">◇</span><div><small>已確認負樣本</small><strong>{exportScope.negative_items}</strong></div></div>
                    </div>
                    {!exportScope.included_items && <p className="inline-warning">{exportApprovedOnly && !exportScope.total_items
                      ? "目前沒有已核准的影像。完成審核後，請重新檢查。"
                      : "所選格式目前沒有可匯出的影像。完成標注、分類或審核後，請重新檢查。"}</p>}
                    {!!exportScope.mask_conflicts?.length && <details className="export-exclusions" open>
                      <summary>{exportScope.mask_conflicts.length} 張含遮罩，所選格式無法完整保存</summary>
                      <p>{maskExportBlocked ? "相容模式已暫停匯出。請取消下列格式，或改選「僅匯出符合格式的影像」。"
                        : "下列影像將整張排除，同張影像上的框也不會匯出。"}</p>
                      <ul>{exportScope.mask_conflicts.map(issue => <li key={issue.item_id}>
                        {issue.name} · {issue.formats.map(id => FORMATS.find(f => f[0] === id)?.[1] ?? id).join("、")}
                      </li>)}</ul>
                    </details>}
                    {exportScope.excluded_items > 0 &&
                      <details className="export-exclusions">
                        <summary>查看排除原因</summary>
                        <ul>{Object.entries(exportScope.excluded_by_reason).map(([reason, count]) => <li key={reason}>{count} 張 · {EXPORT_EXCLUSION[reason] ?? reason}</li>)}</ul>
                        {exportScope.excluded_examples.length > 0 && <ul aria-label="排除範例">
                          {exportScope.excluded_examples.map((item, index) => <li key={index}>
                            {item.name} · {item.work_reason || EXPORT_EXCLUSION[item.reason] || item.reason}
                          </li>)}
                        </ul>}
                      </details>}
                    {!maskExportBlocked && exportScope.included_items > 0 && exportConfirmationCount > 0 && <label className="partial-warning">
                        <input type="checkbox" aria-label="允許部分匯出" checked={allowPartial} onChange={(event) => {
                          const checked = event.target.checked;
                          setAllowPartial(checked);
                          checkedExportRevision.current = checked ? exportScope.revision : "";
                        }} />
                        {exportPolicy === "streamlit"
                          ? <span><strong>我了解並要匯出含待標注影像的資料</strong><small>CSV 會保留空標注列，ImageFolder 仍只收錄有分類的影像。</small></span>
                          : <span><strong>只匯出符合條件的 {exportScope.included_items} 張</strong><small>其餘 {exportScope.excluded_items} 張會從所有所選格式排除。</small></span>}
                      </label>}
                  </>}
                {!reviewConfirmed && <div className="inline-warning"><span aria-hidden="true">!</span><p>尚未確認審核完成。 <button className="text-action" onClick={() => changeStage("review")} type="button">前往審核</button></p></div>}
              </section>
              <section className="card format-card"><div className="section-title"><div><h2>輸出格式</h2><p>可同時選擇多種格式</p></div></div><div className="format-grid">{FORMATS.map(([id, title, description]) => <label className={`format-option ${exportFormats.includes(id) ? "selected" : ""}`} key={id}><input type="checkbox" checked={exportFormats.includes(id)} onChange={() => toggleFormat(id)} /><span className="format-check">✓</span><span className="format-copy"><strong>{title}</strong><small>{description}</small></span><span className="format-symbol">{id === "csv" ? "▤" : id === "imagefolder" ? "▧" : "{ }"}</span></label>)}</div>
                <div className="split-settings"><label className="checkbox-row"><input type="checkbox" checked={enableSplit} onChange={(event) => setEnableSplit(event.target.checked)} /><span>啟用 Train / Val / Test 分割</span></label>{enableSplit && <div className="split-fields">{(["train", "val", "test"] as const).map((key) => <label key={key}>{key.toUpperCase()} (%)<input type="number" min="0" max="100" value={split[key]} onChange={(event) => setSplit((current) => ({ ...current, [key]: Number(event.target.value) }))} /></label>)}<label className="checkbox-row"><input type="checkbox" checked={split.stratified} onChange={(event) => setSplit((current) => ({ ...current, stratified: event.target.checked }))} /><span>依分類分層</span></label><small>目前合計：{split.train + split.val + split.test}%（匯出時會正規化）</small></div>}</div>
              </section>
              <section className="card destination-card"><div className="section-title"><div><h2>輸出位置</h2><p>請選擇新的本機資料夾，避免混入前次的匯出檔案。</p></div></div>
                <DirectoryPathField value={exportFolder} onChange={setExportDir} placeholder="例如：~/exports/inspection-v1"
                  picker={directoryPicker.available ? { label: "選擇匯出資料夾…", onClick: () => void choosePath("export"), disabled: busy, pending: directoryPicker.pending } : undefined} />
                <button className="primary-button export-button" type="button" onClick={() => void exportDataset()} disabled={busy || maskExportBlocked || !exportScope?.included_items}>檢查並開始匯出 <span>→</span></button>
              </section>
              {exportResult && <section className={`card export-result ${exportResult.mode === "done" ? "done" : "blocked"}`} aria-live="polite"><div className="section-title"><div><h2>{exportResult.mode === "done" ? "匯出完成" : "匯出檢查結果"}</h2><p>{exportResult.error ?? `已匯出 ${exportResult.total_items ?? 0} 張，排除 ${exportResult.scope?.excluded_items ?? 0} 張。`}</p></div><span aria-hidden="true">{exportResult.mode === "done" ? "✓" : "!"}</span></div>{exportResult.validation_issues?.length ? <div className="validation-list">{exportResult.validation_issues.slice(0, 30).map((issue, index) => <p className={`validation-issue ${issue.severity}`} key={`${issue.code}-${issue.item_id}-${index}`}><span>{issue.severity === "error" ? "×" : issue.severity === "warning" ? "!" : "i"}</span>{issue.message}</p>)}</div> : null}{exportResult.mode === "done" && <ExportReport result={exportResult} />}</section>}
            </div>
            <aside className="card export-aside"><span className="export-aside-icon">◈</span><p className="eyebrow">DATASET SUMMARY</p><h2>{currentManifest?.name}</h2><div className="summary-row"><span>影像總數</span><strong>{imageCount}</strong></div><div className="summary-row"><span>已標注影像</span><strong>{imageCount - (workspace?.pending ?? imageCount)}</strong></div><div className="summary-row"><span>已審核</span><strong>{approvedCount}</strong></div><div className="summary-row"><span>分類影像</span><strong>{allItems.filter((item) => item.has_classification).length}</strong></div><div className="aside-divider" /><ExportHistory entries={exportHistory} busy={busy} onReveal={(id) => void revealExport(id)} /></aside>
          </div>}
        </section>}
      </main>

    </div>
  );
}
