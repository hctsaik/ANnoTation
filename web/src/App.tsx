import { useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { AnnotationCanvas } from "./AnnotationCanvas";
import { AnalysisSliceLibrary } from "./AnalysisSliceLibrary";
import { CimServicePanel } from "./CimServicePanel";
import { DatasetAnalysis, describeAnalysisFilters } from "./DatasetAnalysis";
import { DatasetReport, ExportHistory, ExportReport } from "./DatasetReport";
import { directoryDefaultPath, directoryName, directoryParams, DirectoryPathField, useDirectoryPicker } from "./DirectoryPathField";
import { ExternalToolControls } from "./ExternalToolControls";
import { ItemThumbnail } from "./ItemThumbnail";
import { LegacyImportPanel } from "./LegacyImportPanel";
import { ModelPanel } from "./ModelPanel";
import { ReviewGallery } from "./ReviewGallery";
import { ReviewGalleryDetail } from "./ReviewGalleryDetail";
import { ReviewProgress, type ReviewFilter } from "./ReviewProgress";
import { UnifiedAssetQueue } from "./UnifiedAssetQueue";
import { VideoTrackingPanel } from "./VideoTrackingPanel";
import { api, loadImageUrl } from "./api";
import { isDesktopHost, isNativeAppHost, pickExecutable, type DirectorySelection } from "./host";
import { filterItems } from "./annotationModel";
import { downloadAnalysisCsv } from "./analysisCsv";
import { analyzeDataset, EMPTY_ANALYSIS_FILTERS, type AnalysisFilters } from "./datasetAnalysisModel";
import type { SavedAnalysisSlice } from "./savedAnalysisSlices";
import type { ModelOverlay, QueueModelPreviewRequest } from "./modelPreview";
import type { Annotation, ExportHistoryEntry, ExportPolicy, ExportResult, ExportScope, IwiscTask, IwiscTenant, Item, LabelAnalysis, LocalSourcePreview, Manifest, PendingLvHandoff, RemoteDataset, Stage, Workspace } from "./types";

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
  unsupported_annotation: "圖形或標籤不符合格式",
  missing_classification: "缺少整張圖片分類",
  unfinished_detection: "尚無有效框選或經審核的負樣本",
  unfinished: "尚未完成標注",
};

const REVIEW_ADVANCE_KEY = "annotation-review-auto-advance";
const REVIEW_GALLERY_PAGE_SIZE = 30;
const ITEM_PAGE_SIZE = 20;
const ANNOTATION_ADVANCE_KEY = "annotation-save-auto-advance";
const CLASSIFICATION_ADVANCE_KEY = "annotation-classification-auto-advance";
const WORKBENCH_LAYOUT_KEY = "annotation-workbench-layout";
const EXPORT_OPTIONS_KEY = "annotation-export-options";
const DEFAULT_EXPORT_SPLIT = { train: 70, val: 15, test: 15, stratified: true };
const LOCAL_IMAGE_EXTENSIONS = [".jpg", ".jpeg", ".png", ".bmp", ".webp", ".tif", ".tiff"];
const TOOL_NAMES: Record<string, string> = { "x-anylabeling": "X-AnyLabeling", labelme: "LabelMe", isat: "ISAT-SAM" };
type DataPanel = "source" | "labels" | "cim" | "video" | "queue" | "legacy";
const REVIEW_STATUS_LABELS = { pending: "待審查", approved: "已核准", rejected: "已退回" };

function readExportOptions() {
  const policy: ExportPolicy = "streamlit";
  const defaults = { formats: ["coco_json"], enableSplit: false, split: DEFAULT_EXPORT_SPLIT, policy };
  try {
    const saved = JSON.parse(localStorage.getItem(EXPORT_OPTIONS_KEY) ?? "{}");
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

function ImportedSourcePreview({ workspace, thumbnailRevision }: { workspace: Workspace; thumbnailRevision: number }) {
  const [open, setOpen] = useState(false);
  const samples = workspace.items.slice(0, 20);
  return <details className="imported-source-preview" onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary>預覽已匯入影像</summary>
    {open && <section aria-label="已匯入資料集預覽">
      <p className="field-help">{workspace.manifest_name} · 前 {samples.length.toLocaleString()} 張（共 {workspace.total.toLocaleString()} 張）</p>
      <div className="source-preview-grid">{samples.map((item) => {
        const name = imageDisplayName(item);
        return <figure key={item.item_id}>
          <div><ItemThumbnail key={`${item.item_id}:${thumbnailRevision}`} manifestId={workspace.manifest_id} itemId={item.item_id} /></div>
          <figcaption title={name}>{name}</figcaption>
        </figure>;
      })}</div>
    </section>}
  </details>;
}

export default function App() {
  const desktopHost = isDesktopHost();
  const filePickerHost = desktopHost || isNativeAppHost();
  const directoryPicker = useDirectoryPicker();
  const [manifests, setManifests] = useState<Manifest[]>([]);
  const [manifestId, setManifestId] = useState("");
  const [workspace, setWorkspace] = useState<Workspace | null>(null);
  const [stage, setStage] = useState<Stage>("workspace");
  const [analysisVisited, setAnalysisVisited] = useState(false);
  const [analysisPanel, setAnalysisPanel] = useState<"samples" | "report">("samples");
  const [analysisFilters, setAnalysisFilters] = useState<AnalysisFilters>(EMPTY_ANALYSIS_FILTERS);
  const [analysisScope, setAnalysisScope] = useState<{ ids: ReadonlySet<string>; name?: string } | null>(null);
  const [analysisSelectedId, setAnalysisSelectedId] = useState("");
  const analysisScrollTop = useRef(0);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [panel, setPanel] = useState<DataPanel>("source");
  const [videoVisited, setVideoVisited] = useState(false);
  const [videoDirty, setVideoDirty] = useState(false);
  const [requestedVideoSession, setRequestedVideoSession] = useState("");
  const [sourceMode, setSourceMode] = useState<"local" | "remote" | "iwisc">("local");
  const [sourceFolder, setFolderPath] = useState<DirectorySelection>("");
  const folderPath = directoryName(sourceFolder);
  const [datasetName, setDatasetName] = useState("");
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
  const [canvasFocus, setCanvasFocus] = useState(false);
  const [workbenchLayout, setWorkbenchLayout] = useState(() => {
    const saved = localStorage.getItem(WORKBENCH_LAYOUT_KEY);
    return saved === "standard" || saved === "balanced" ? saved : "image";
  });
  const [inspector, setInspector] = useState<InspectorTab>("objects");
  const [queuePreviewRequest, setQueuePreviewRequest] = useState<(QueueModelPreviewRequest & { manifestId: string }) | null>(null);
  const [objectListTarget, setObjectListTarget] = useState<HTMLDivElement | null>(null);
  const activeClassByManifest = useRef(new Map<string, string>());
  const resumeCanvasFor = useRef("");
  const editorColumn = useRef<HTMLElement>(null);
  const [detail, setDetail] = useState<{ item: Item; annotation: Annotation } | null>(null);
  const [imageUrl, setImageUrl] = useState("");
  const [dirty, setDirty] = useState(false);
  const annotationSaveInFlight = useRef(false);
  const backgroundRefreshInFlight = useRef(false);
  const backgroundRefreshScope = useRef({ manifestId: "", selectedId: "", blocked: true });
  const lastImageByManifest = useRef(new Map<string, string>());
  const [search, setSearch] = useState("");
  const searchInput = useRef<HTMLInputElement>(null);
  const [statusFilter, setStatusFilter] = useState("all");
  const [classificationFilter, setClassificationFilter] = useState("all");
  const [confidenceFilter, setConfidenceFilter] = useState("all");
  const [labelFilter, setLabelFilter] = useState("all");
  const [reviewObjectFilter, setReviewObjectFilter] = useState("all");
  const [page, setPage] = useState(0);
  const [labelsText, setLabelsText] = useState("");
  const [classificationLabelsText, setClassificationLabelsText] = useState("");
  const [tool, setTool] = useState("x-anylabeling");
  const [toolExecutable, setToolExecutable] = useState("");
  const [externalToolSessionRevision, setExternalToolSessionRevision] = useState(0);
  const [classification, setClassification] = useState("");
  const classificationCard = useRef<HTMLElement>(null);
  const classificationWriteInFlight = useRef(false);
  const [classificationAutoAdvance, setClassificationAutoAdvance] = useState(() => localStorage.getItem(CLASSIFICATION_ADVANCE_KEY) !== "false");
  const [reviewComment, setReviewComment] = useState("");
  const reviewDrafts = useRef(new Map<string, string>());
  const [reviewAutoAdvance, setReviewAutoAdvance] = useState(() => localStorage.getItem(REVIEW_ADVANCE_KEY) === "true");
  const [annotationAutoAdvance, setAnnotationAutoAdvance] = useState(() => localStorage.getItem(ANNOTATION_ADVANCE_KEY) === "true");
  const [reviewGallery, setReviewGallery] = useState(true);
  const [reviewGalleryTarget, setReviewGalleryTarget] = useState<{ manifestId: string; itemId: string } | null>(null);
  const [reviewDetailReload, setReviewDetailReload] = useState(0);
  const [lastReview, setLastReview] = useState<{ manifestId: string; itemId: string; name: string } | null>(null);
  const reviewWriteInFlight = useRef(false);
  const itemSidebar = useRef<HTMLElement>(null);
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
  const exportConfirmationCount = exportScope?.confirmation_items ?? exportScope?.excluded_items ?? 0;

  useEffect(() => {
    try {
      localStorage.setItem(EXPORT_OPTIONS_KEY, JSON.stringify({ formats: exportFormats, enableSplit, split, policy: exportPolicy }));
    } catch {
      // Export options still apply in the current tab when browser storage is unavailable.
    }
  }, [exportFormats, enableSplit, split, exportPolicy]);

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
      if (kind === "dataset") setFolderPath(selected);
      else setExportDir(selected);
    } catch (reason) {
      setError(shortError(reason));
    }
  }

  useEffect(() => {
    let active = true;
    api.manifests().then(({ manifests: found }) => {
      if (!active) return;
      setManifests(found);
      if (found[0]) setManifestId(found[0].manifest_id);
      setLoading(false);
    }).catch((reason: unknown) => {
      if (!active) return;
      setError(shortError(reason));
      setLoading(false);
    });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    const warnBeforeLeaving = (event: BeforeUnloadEvent) => {
      if (!dirty && !videoDirty && !reviewDrafts.current.size) return;
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warnBeforeLeaving);
    return () => window.removeEventListener("beforeunload", warnBeforeLeaving);
  }, [dirty, videoDirty]);

  useEffect(() => {
    let pendingFocus = 0;
    function focusSearch(event: KeyboardEvent) {
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey || event.isComposing ||
        event.key.toLowerCase() !== "k" || !searchInput.current) return;
      event.preventDefault();
      setCanvasFocus(false);
      cancelAnimationFrame(pendingFocus);
      pendingFocus = requestAnimationFrame(() => {
        searchInput.current?.focus();
        searchInput.current?.select();
      });
    }
    window.addEventListener("keydown", focusSearch);
    return () => {
      cancelAnimationFrame(pendingFocus);
      window.removeEventListener("keydown", focusSearch);
    };
  }, []);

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
    setBusy(true);
    setError("");
    api.workspace(manifestId, {}).then((value) => {
      if (!active) return;
      setWorkspace(value);
      setLabelsText(value.labels.join("\n"));
      setClassificationLabelsText(value.classification_labels.join("\n"));
      setTool(value.annotation_tool);
      const previousItem = lastImageByManifest.current.get(manifestId);
      const position = Math.max(0, value.items.findIndex((item) => item.item_id === previousItem));
      setSelectedId(value.items[position]?.item_id ?? "");
      setPage(Math.floor(position / pageSize));
      setBusy(false);
    }).catch((reason: unknown) => {
      if (!active) return;
      setError(shortError(reason));
      setWorkspace(null);
      setBusy(false);
    });
    return () => { active = false; };
  }, [manifestId]);

  useEffect(() => {
    if (!manifestId || !selectedId) {
      setDetail(null);
      setImageUrl("");
      return;
    }
    let active = true;
    let objectUrl = "";
    setDetail(null);
    setImageUrl("");
    setReviewComment("");
    const imageRequest = loadImageUrl(manifestId, selectedId).then((url) => {
      if (active) objectUrl = url;
      else URL.revokeObjectURL(url);
      return { url };
    }, (reason: unknown) => ({ reason }));

    function dispose() {
      if (!active) return;
      active = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    }

    void api.detail(manifestId, selectedId).then(async (value) => {
      if (!active) return;
      setDetail(value);
      setClassification(value.item.classification ?? "");
      setReviewComment(reviewDrafts.current.get(`${manifestId}:${selectedId}`) ?? value.item.review_comment ?? "");
      const image = await imageRequest;
      if (!active) return;
      if ("reason" in image) setError(shortError(image.reason));
      else setImageUrl(image.url);
    }).catch((reason: unknown) => {
      if (!active) return;
      dispose();
      setError(shortError(reason));
    });
    return dispose;
  }, [manifestId, selectedId, reviewDetailReload]);

  useEffect(() => {
    if (!manifestId) return;
    let active = true;
    setReviewConfirmed(localStorage.getItem(reviewKey(manifestId)) === "true");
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

  useEffect(() => {
    const latest = pendingLvHandoffs[0];
    if (stage !== "data" || panel !== "source" || sourceMode !== "local" || !latest ||
        offeredLvHandoff.current === latest.id) return;
    offeredLvHandoff.current = latest.id;
    if (folderPath.trim() || datasetName.trim()) return;
    setFolderPath(latest.folder_path);
    setDatasetName(latest.name);
    setRecursive(false);
  }, [stage, panel, sourceMode, pendingLvHandoffs, folderPath, datasetName]);

  useLayoutEffect(() => {
    document.scrollingElement?.scrollTo?.(0, stage === "analysis" ? analysisScrollTop.current : 0);
  }, [stage, manifestId]);

  useLayoutEffect(() => {
    backgroundRefreshScope.current = { manifestId, selectedId, blocked: stage !== "workspace" || busy || dirty };
  }, [stage, manifestId, selectedId, busy, dirty]);

  const allItems = workspace?.items ?? NO_ITEMS;
  const reviewLabels = useMemo(() => stage === "review"
    ? [...new Set([...(workspace?.labels ?? []), ...allItems.flatMap((item) => item.labels ?? [])])].sort()
    : [], [allItems, stage, workspace?.labels]);
  const availableClasses = useMemo(() => [...new Set([
    ...(workspace?.classification_labels ?? []), ...allItems.flatMap((item) => item.classification ? [item.classification] : []),
  ])], [allItems, workspace?.classification_labels]);
  const selectedLvHandoff = typeof sourceFolder === "string" && pendingLvHandoffs.find((handoff) => handoff.folder_path === sourceFolder);
  const localDirectory = selectedLvHandoff && isNativeAppHost() ? { lv_handoff_id: selectedLvHandoff.id }
    : directoryParams(sourceFolder, "folder_path", "folder_grant_id");
  const localSourceKey = JSON.stringify([localDirectory, recursive, imageExtensions]);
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
  const filteredItems = useMemo(
    () => filterItems(scopedItems, search, statusFilter, classificationFilter, confidenceFilter, labelFilter, reviewObjectFilter),
    [scopedItems, search, statusFilter, classificationFilter, confidenceFilter, labelFilter, reviewObjectFilter],
  );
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
  const iwiscFinalLabel = iwiscFinalClass.taskId === linkedIwiscTask?.task_id
    ? iwiscFinalClass.label : linkedIwiscTask?.new_classification ?? "";
  const currentItem = scopedItems.find((item) => item.item_id === selectedId) ?? null;
  const selectedDetailReady = detail?.item.item_id === selectedId;
  const classSourceLabels = selectedDetailReady ? detail?.item.class_source_labels : undefined;
  const canvasFolder = currentItem ? currentItem.relative_folder ?? "" : null;
  const canvasLabels = useMemo(() => {
    if (workspace?.labels.length) return workspace.labels;
    if (classSourceLabels?.length) return classSourceLabels;
    if (canvasFolder === null) return [];
    const siblings = allItems.filter((item) => (item.relative_folder ?? "") === canvasFolder);
    siblings.sort((left, right) => left.name.localeCompare(right.name));
    const labels = siblings.flatMap((item) => item.shapes?.map((shape) => shape.label) ?? item.labels ?? []);
    return [...new Set(labels.filter((label) => typeof label === "string" && label.trim()))];
  }, [allItems, canvasFolder, classSourceLabels, workspace?.labels]);
  const imageCount = workspace?.total ?? currentManifest?.item_count ?? 0;
  const approvedCount = allItems.filter((item) => item.review_status === "approved").length;
  const approvedInScope = analysisSlice ? scopedItems.filter((item) => item.review_status === "approved").length : approvedCount;
  const rejectedInScope = scopedItems.filter((item) => item.review_status === "rejected").length;
  const pendingInScope = scopedItems.length - approvedInScope - rejectedInScope;
  const reviewReady = selectedDetailReady && Boolean(imageUrl) && !linkedTaskCompleted && !dirty;
  const galleryDetail = reviewGalleryTarget?.manifestId === manifestId && reviewGalleryTarget?.itemId === selectedId
    ? (selectedDetailReady ? detail?.item : currentItem) : null;
  const reviewDraftKey = `${manifestId}:${selectedId}`;
  const selectedQueueIndex = filteredItems.findIndex((item) => item.item_id === selectedId);
  const selectedItemIndex = scopedItems.findIndex((item) => item.item_id === selectedId);
  const queueIds = new Set(filteredItems.map((item) => item.item_id));
  const previousItem = selectedQueueIndex >= 0
    ? filteredItems[selectedQueueIndex - 1]
    : scopedItems.slice(0, Math.max(0, selectedItemIndex)).reverse().find((item) => queueIds.has(item.item_id));
  const nextItem = selectedQueueIndex >= 0
    ? filteredItems[selectedQueueIndex + 1]
    : scopedItems.slice(selectedItemIndex + 1).find((item) => queueIds.has(item.item_id));
  const duplicateHandoff = workspace?.handoff_context?.kind === "duplicate_pair_review"
    ? workspace.handoff_context
    : null;
  const currentModelOverlay = modelOverlay?.manifestId === manifestId && modelOverlay.itemId === selectedId ? modelOverlay : undefined;
  const pendingAnnotations = stage === "workspace" ? scopedItems.filter((item) => !item.has_annotation &&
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
  }, [stage, selectedId, listPage, canvasFocus]);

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
    if (stage !== "workspace" || busy || linkedTaskCompleted) return;
    const annotationShortcut = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.repeat || event.ctrlKey || event.metaKey || event.altKey) return;
      const target = event.target;
      if (target instanceof HTMLElement && (target.isContentEditable || target.closest("input, textarea, select, [role='textbox'], dialog[open]"))) return;
      const key = event.key.toLowerCase();
      const focusedCanvas = target instanceof HTMLCanvasElement;
      if (event.shiftKey && key === "n" && selectedId) {
        event.preventDefault();
        const following = selectedQueueIndex >= 0 ? filteredItems.slice(selectedQueueIndex + 1)
          : scopedItems.slice(selectedItemIndex + 1).filter((item) => queueIds.has(item.item_id));
        const pending = following.find((item) => !item.has_annotation);
        if (pending) chooseItem(pending.item_id, true);
        else setNotice("目前篩選沒有下一張待標注影像");
        return;
      }
      const digit = event.shiftKey ? /^(?:Digit|Numpad)([1-9])$/.exec(event.code)?.[1] : key;
      const inClassification = target instanceof Node && classificationCard.current?.contains(target);
      if (digit && /^[1-9]$/.test(digit) && selectedDetailReady && (event.shiftKey || inClassification)) {
        const label = workspace?.classification_labels[Number(digit) - 1];
        if (label) {
          event.preventDefault();
          void saveClassification(label, focusedCanvas);
        }
      }
      if (event.shiftKey) return;
      if (key === "a" && selectedId) {
        event.preventDefault();
        void launchTool();
        return;
      }
      const legacyNavigation = ["j", "k", "arrowdown", "arrowup"].includes(key);
      if (legacyNavigation || ["n", "pagedown", "p", "pageup"].includes(key)) {
        if ((key.startsWith("page") && !focusedCanvas) || (key.startsWith("arrow") && focusedCanvas)) return;
        const forward = ["n", "j", "pagedown", "arrowdown"].includes(key);
        const item = forward ? nextItem ?? (legacyNavigation ? filteredItems[0] : undefined)
          : previousItem ?? (legacyNavigation ? filteredItems.at(-1) : undefined);
        if (item && item.item_id !== selectedId) {
          event.preventDefault();
          chooseItem(item.item_id, focusedCanvas);
        }
      }
    };
    window.addEventListener("keydown", annotationShortcut);
    return () => window.removeEventListener("keydown", annotationShortcut);
  });

  async function refreshWorkspace(id = manifestId, resetCanvas = true) {
    if (!id) return;
    setBusy(true);
    try {
      const value = await api.workspace(id, {});
      setWorkspace(value);
      setManifests((previous) => previous.map((item) => item.manifest_id === id ? { ...item, name: value.manifest_name, item_count: value.total } : item));
      if (id === manifestId && selectedId && value.items.some((item) => item.item_id === selectedId)) {
        const refreshed = await api.detail(id, selectedId);
        setDetail(refreshed);
        setClassification(refreshed.item.classification ?? "");
        setReviewComment(reviewDrafts.current.get(`${id}:${selectedId}`) ?? refreshed.item.review_comment ?? "");
        setDirty(false);
        if (resetCanvas) setCanvasRevision((current) => current + 1);
      }
    } catch (reason) {
      setError(shortError(reason));
    } finally {
      setBusy(false);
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
        setWorkspace(value);
        setManifests((previous) => previous.map((item) => item.manifest_id === scope.manifestId ? { ...item, item_count: value.total } : item));
        markReviewConfirmed(false);
      }
      if (refreshed) {
        setDetail(refreshed);
        setClassification(refreshed.item.classification ?? "");
        setReviewComment(reviewDrafts.current.get(`${scope.manifestId}:${scope.selectedId}`) ?? refreshed.item.review_comment ?? "");
        if (shapesChanged) setCanvasRevision((current) => current + 1);
      }
    } finally {
      backgroundRefreshInFlight.current = false;
    }
  }

  async function persistCurrentAnnotation() {
    if (!dirty) return;
    if (!manifestId || !detail || detail.item.item_id !== selectedId || linkedTaskCompleted) {
      throw new Error("目前影像無法保存");
    }
    const { annotation } = detail;
    const saved = await api.saveAnnotation(manifestId, selectedId, annotation);
    if (!saved.saved) throw new Error("本機服務未確認保存成功");

    // Keep the filtered queue in sync without rescanning every image on each save.
    const itemUpdate = {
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
    setWorkspace((current) => {
      if (!current) return current;
      const items = current.items.map((item) => item.item_id === selectedId ? { ...item, ...itemUpdate } : item);
      const annotated = items.filter((item) => item.has_annotation).length;
      return { ...current, items, annotated, pending: Math.max(0, current.total - annotated) };
    });
    markReviewConfirmed(false);
    setDirty(false);
    setNotice("標注已保存");
  }

  async function afterSavingAnnotation(action: () => void, failure: string) {
    if (busy || annotationSaveInFlight.current) return;
    setError("");
    if (!dirty) {
      action();
      return;
    }
    annotationSaveInFlight.current = true;
    setBusy(true);
    try {
      await persistCurrentAnnotation();
      action();
    } catch (reason) {
      setError(`${failure}：${shortError(reason)}`);
    } finally {
      annotationSaveInFlight.current = false;
      setBusy(false);
    }
  }

  async function completeLinkedIwiscTask(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!manifestId || !linkedIwiscTask || linkedTaskCompleted) return;
    setBusy(true);
    setError("");
    try {
      await persistCurrentAnnotation();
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
      setBusy(false);
    }
  }

  function selectItem(itemId: string, queueIndex: number, resumeCanvas = false) {
    resumeCanvasFor.current = resumeCanvas ? itemId : "";
    lastImageByManifest.current.set(manifestId, itemId);
    setDetail(null);
    setImageUrl("");
    setSelectedId(itemId);
    setAnalysisSelectedId(itemId);
    if (queueIndex >= 0) setPage(Math.floor(queueIndex / pageSize));
  }

  function jumpToCanvas() {
    editorColumn.current?.scrollIntoView({ block: "start" });
    editorColumn.current?.querySelector("canvas")?.focus({ preventScroll: true });
  }

  function chooseItem(itemId: string, resumeCanvas = false, revealCanvas = false) {
    if (revealCanvas && itemId === selectedId) jumpToCanvas();
    if (!itemId || itemId === selectedId || (analysisSlice && !analysisSlice.has(itemId))) return;
    void afterSavingAnnotation(() => {
      selectItem(itemId, filteredItems.findIndex((item) => item.item_id === itemId), resumeCanvas);
      if (revealCanvas) jumpToCanvas();
    }, "切換圖片前無法保存");
  }

  function activateManifest(nextId: string) {
    if (nextId === manifestId) return;
    if (selectedId) lastImageByManifest.current.set(manifestId, selectedId);
    setManifestId(nextId);
    setInspector("objects");
    setSelectedId("");
    setWorkspace(null);
    setDetail(null);
    setImageUrl("");
    setAnalysisFilters(EMPTY_ANALYSIS_FILTERS);
    setAnalysisScope(null);
    setAnalysisSelectedId("");
    analysisScrollTop.current = 0;
    clearFilters();
  }

  function chooseManifest(nextId: string, openWorkbench = false) {
    if (nextId === manifestId && !openWorkbench) return;
    void afterSavingAnnotation(() => {
      activateManifest(nextId);
      if (openWorkbench) setStage("workspace");
    }, "切換資料集前無法保存");
  }

  async function createDataset(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || dirty) return;
    setBusy(true);
    setError("");
    try {
      const selectedRemote = remoteDatasets.find((item) => item.dataset_id === remoteDatasetId);
      const params = sourceMode === "local"
        ? { mode: "local", ...localDirectory, manifest_name: datasetName, recursive, extensions: imageExtensions }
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
      const created = await api.createDataset(params);
      const result = await api.manifests();
      setManifests(result.manifests);
      activateManifest(created.manifest_id);
      setStage("workspace");
      setNotice(sourceMode === "iwisc"
        ? `任務 ${created.iwisc_ant_id || selectedIwiscAntId} 已載入，共 ${created.item_count} 張圖片`
        : `資料集已建立，共 ${created.item_count} 張圖片`);
      setFolderPath("");
      setDatasetName("");
      setSelectedIwiscAntId("");
    } catch (reason) {
      setError(shortError(reason));
    } finally {
      setBusy(false);
    }
  }

  async function previewLocalFolder() {
    if (!folderPath.trim() || !imageExtensions.length || busy) return;
    setBusy(true);
    setError("");
    try {
      const result = await api.previewLocalSource({ ...localDirectory, recursive, extensions: imageExtensions });
      setLocalSourcePreview({ key: localSourceKey, result });
    } catch (reason) {
      setLocalSourcePreview(null);
      setError(shortError(reason));
    } finally {
      setBusy(false);
    }
  }

  async function loadRemoteDatasets() {
    setBusy(true);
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
      setBusy(false);
    }
  }

  async function openImportedDataset(manifest: Pick<Manifest, "manifest_id"> & Partial<Pick<Manifest, "name">>, itemId?: string) {
    if (busy || dirty) return;
    setBusy(true);
    setError("");
    try {
      const result = await api.manifests();
      setManifests(result.manifests);
      const name = manifest.name ?? result.manifests.find((entry) => entry.manifest_id === manifest.manifest_id)?.name;
      activateManifest(manifest.manifest_id);
      if (itemId) {
        if (manifest.manifest_id === manifestId) {
          setAnalysisScope(null);
          clearFilters();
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
      setBusy(false);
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
    setBusy(true);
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
      setBusy(false);
    }
  }

  async function registerIwiscTenant() {
    setBusy(true);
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
      setBusy(false);
    }
  }

  async function saveSettings() {
    if (!manifestId) return;
    setBusy(true);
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
      setBusy(false);
    }
  }

  async function saveClassification(label: string, resumeCanvas = false) {
    if (!manifestId || !selectedId || !selectedDetailReady || linkedTaskCompleted || busy || annotationSaveInFlight.current || classificationWriteInFlight.current) return;
    const nextItems = label && classificationAutoAdvance
      ? [...filteredItems.slice(selectedQueueIndex + 1), ...filteredItems.slice(0, Math.max(0, selectedQueueIndex))]
      : [];
    const target = nextItems.find((item) => !item.has_classification) ?? nextItems[0];
    classificationWriteInFlight.current = true;
    setBusy(true);
    setError("");
    setClassification(label);
    try {
      if (target && dirty) await persistCurrentAnnotation();
      await api.saveClassification(manifestId, selectedId, label);
      setWorkspace((current) => current ? {
        ...current,
        items: current.items.map((item) => item.item_id === selectedId ? { ...item, classification: label, has_classification: Boolean(label) } : item),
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
      setBusy(false);
    }
  }

  function changeReviewNote(value: string) {
    setReviewComment(value);
    if (value === (detail?.item.review_comment ?? "")) reviewDrafts.current.delete(reviewDraftKey);
    else reviewDrafts.current.set(reviewDraftKey, value);
  }

  function changeReviewAdvance(enabled: boolean) {
    setReviewAutoAdvance(enabled);
    localStorage.setItem(REVIEW_ADVANCE_KEY, String(enabled));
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
      if (!imageUrl) setReviewDetailReload((current) => current + 1);
    });
  }

  function selectReviewScope(filter: ReviewFilter) {
    const nextFilter = filter === statusFilter ? "all" : filter;
    const queue = filterItems(scopedItems, search, nextFilter, classificationFilter, confidenceFilter, labelFilter, reviewObjectFilter);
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
    setBusy(true);
    setError("");
    try {
      const result = negative
        ? await api.review(manifestId, itemId, status, comment, true)
        : await api.review(manifestId, itemId, status, comment);
      const review = {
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
        setDetail((current) => current?.item.item_id === itemId ? { ...current, item: { ...current.item, ...review } } : current);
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
        const queue = filterItems(scopedItems.map(applyReview), search, statusFilter, classificationFilter, confidenceFilter, labelFilter, reviewObjectFilter);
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
      setBusy(false);
    }
  }

  function saveFromEditor() {
    const resumeCanvas = document.activeElement instanceof HTMLCanvasElement;
    void afterSavingAnnotation(() => {
      if (stage === "workspace" && annotationAutoAdvance && nextItem) {
        selectItem(nextItem.item_id, filteredItems.indexOf(nextItem), resumeCanvas);
      }
    }, "保存標注失敗");
  }

  function changeAnnotationAdvance(enabled: boolean) {
    setAnnotationAutoAdvance(enabled);
    localStorage.setItem(ANNOTATION_ADVANCE_KEY, String(enabled));
  }

  async function updateLabels(action: string, body: Record<string, unknown>, onSuccess?: () => void) {
    if (!manifestId || busy || dirty) return;
    setBusy(true);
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
      setBusy(false);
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
    setBusy(true);
    setError("");
    try {
      await persistCurrentAnnotation();
      if (itemId !== selectedId) selectItem(itemId, filteredItems.findIndex((item) => item.item_id === itemId));
      const result = await api.launchTool(manifestId, itemId, requestedTool, requestedTool === tool ? toolExecutable : "");
      setNotice(result?.managed_folder ? "已要求 X-AnyLabeling 開啟批次工作副本中的目前圖片" : "已要求本機標注工具開啟目前圖片");
    } catch (reason) {
      setError(shortError(reason));
    } finally {
      if (requestedTool === "x-anylabeling") setExternalToolSessionRevision((revision) => revision + 1);
      annotationSaveInFlight.current = false;
      setBusy(false);
    }
  }

  function previewQueue(request: QueueModelPreviewRequest) {
    const [itemId] = request.itemIds;
    if (!manifestId || !itemId || linkedTaskCompleted) return;
    void afterSavingAnnotation(() => {
      if (request.scope === "single" && itemId !== selectedId) selectItem(itemId, filteredItems.findIndex((item) => item.item_id === itemId));
      setInspector("model");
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
    if (!manifestId || !exportScope) return;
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
    setBusy(true);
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
      setBusy(false);
    }
  }

  function clearFilters() {
    setSearch("");
    setPage(0);
    setStatusFilter("all");
    setClassificationFilter("all");
    setConfidenceFilter("all");
    setLabelFilter("all");
    setReviewObjectFilter("all");
  }

  function continueAnnotation() {
    const first = pendingAnnotations[0];
    if (!first) return;
    void afterSavingAnnotation(() => {
      clearFilters();
      setStatusFilter("pending");
      if (first.item_id !== selectedId) selectItem(first.item_id, 0, true);
      else jumpToCanvas();
    }, "切換待標注圖片前無法保存");
  }

  function changeStage(next: Stage, nextPanel?: DataPanel) {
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
      clearFilters();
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
      clearFilters();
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
        clearFilters();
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
    if (manifestId) localStorage.setItem(reviewKey(manifestId), String(checked));
  }

  function changeStatusFilter(value: string) {
    setStatusFilter(value);
    setPage(0);
  }

  if (loading) return <main className="boot-screen"><div className="brand-mark">A</div><p>正在連線到本機工作區…</p></main>;

  return (
    <div className="app-shell" onKeyDown={(event) => {
      if (event.defaultPrevented || event.nativeEvent.isComposing || event.repeat || event.altKey || event.shiftKey ||
        !(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== "s" ||
        (stage !== "workspace" && stage !== "review") || !dirty) return;
      event.preventDefault();
      if (!busy && !linkedTaskCompleted) saveFromEditor();
    }}>
      <header className="topbar">
        <div className="brand-lockup"><div className="brand-mark" aria-hidden="true">A</div><strong>ANnoTation</strong></div>
        <nav className="stage-nav" aria-label="工作流程">
          {STAGES.map((item) => <button key={item.id} type="button" className={`stage-tab ${stage === item.id ? "active" : ""}`} aria-current={stage === item.id ? "page" : undefined} disabled={busy} onClick={() => changeStage(item.id)}>{item.label}</button>)}
        </nav>
        <div className="topbar-right">
          {manifests.length > 0 && <select className="dataset-switcher" aria-label="目前資料集" value={manifestId} disabled={busy} onChange={(event) => chooseManifest(event.target.value)}>
            {manifests.map((item) => <option key={item.manifest_id} value={item.manifest_id}>{item.name} · {item.item_count.toLocaleString()} 張</option>)}
          </select>}
          <span className="local-badge"><i aria-hidden="true" />本機工作區</span>
        </div>
      </header>

      <main className={`main-content${stage === "workspace" ? " studio-content" : ""}`}>
        {stage === "workspace" && !error && notice === "標注已保存"
          ? <span className="visually-hidden" role="status">{notice}</span>
          : (error || notice) && <div className={`notice ${error ? "error" : "success"}`} role={error ? "alert" : "status"}><span>{error || notice}</span><button onClick={() => { setError(""); setNotice(""); }} aria-label="關閉訊息" type="button">×</button></div>}
        {busy && <div className="busy-line" aria-label="處理中"><span /></div>}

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
          <div className="page-heading"><div><h1>資料集與標籤</h1><p className="page-description">建立本機影像資料集，設定標注類別。</p></div></div>
          <div className="subnav data-subnav"><button className={panel === "source" ? "selected" : ""} onClick={() => setPanel("source")} type="button">資料來源</button><button className={panel === "queue" ? "selected" : ""} onClick={() => { setRequestedVideoSession(""); setPanel("queue"); }} type="button">統一標注佇列</button><button className={panel === "labels" ? "selected" : ""} onClick={() => setPanel("labels")} type="button">標籤管理</button><button className={panel === "cim" ? "selected" : ""} onClick={() => setPanel("cim")} type="button">CIM Service</button><button className={panel === "video" ? "selected" : ""} onClick={() => { setVideoVisited(true); setPanel("video"); }} type="button">影片追蹤</button><button className={panel === "legacy" ? "selected" : ""} onClick={() => { setRequestedVideoSession(""); setPanel("legacy"); }} type="button">匯入舊版紀錄</button></div>
          {panel === "video" ? null : panel === "queue" ? <UnifiedAssetQueue
            onOpenImage={(nextManifestId, itemId) => void openImportedDataset({ manifest_id: nextManifestId }, itemId)}
            onOpenVideo={(sessionId) => { setRequestedVideoSession(sessionId); setVideoVisited(true); setPanel("video"); }} />
            : panel === "legacy" ? <LegacyImportPanel onOpenVideo={(sessionId) => {
              setRequestedVideoSession(sessionId);
              setVideoVisited(true);
              setPanel("video");
            }} onImported={() => {
              void api.manifests().then(({ manifests }) => {
                setManifests(manifests);
                if (manifests[0]) setManifestId((current) => current || manifests[0].manifest_id);
              }).catch((reason: unknown) => setError(shortError(reason)));
            }} />
            : panel === "cim" ? <CimServicePanel manifestId={manifestId} manifestName={currentManifest?.name}
            disabled={busy || dirty} onManifestCreated={(manifest) => void openImportedDataset(manifest)} /> : panel === "source" ? <div className="data-layout">
            <section className="card source-card"><div className="card-title"><span className="card-icon mint">＋</span><div><h2>{sourceMode === "local" ? "新增本機資料集" : sourceMode === "remote" ? "從遠端 Service 載入資料集" : "載入 iWISC 標註任務"}</h2><p>{sourceMode === "local" ? "選擇含有圖片的資料夾作為工作來源" : sourceMode === "remote" ? "先連線取得資料集清單，再下載選取的資料集" : "選擇外部系統與任務，認領後將影像載入本機工作區"}</p></div></div>
              <form onSubmit={createDataset} className="form-stack">
                <label>來源類型<select aria-label="來源類型" value={sourceMode} onChange={(event) => { const value = event.target.value as "local" | "remote" | "iwisc"; setSourceMode(value); setRemoteDatasets([]); setRemoteDatasetId(""); setIwiscTasks([]); setIwiscTasksLoaded(false); setSelectedIwiscAntId(""); }}><option value="local">本機資料夾</option><option value="remote">遠端 Service</option><option value="iwisc">iWISC 任務</option></select></label>
                {sourceMode === "local" ? <>
                  {pendingLvHandoffs.length > 0 && <label>VisualLatent 待處理交辦<select aria-label="VisualLatent 待處理交辦"
                    value={pendingLvHandoffs.find((handoff) => handoff.folder_path === folderPath)?.id ?? ""}
                    onChange={(event) => {
                      const handoff = pendingLvHandoffs.find((entry) => entry.id === event.target.value);
                      if (handoff) { setFolderPath(handoff.folder_path); setDatasetName(handoff.name); setRecursive(false); }
                    }}>
                    <option value="" disabled>選擇一批交辦以填入資料夾</option>
                    {pendingLvHandoffs.map((handoff) => <option key={handoff.id} value={handoff.id}>{handoff.name}{handoff.task ? ` · ${handoff.task}` : ""}{handoff.count != null ? ` · ${handoff.count} 張` : ""}</option>)}
                  </select></label>}
                  <DirectoryPathField value={sourceFolder} onChange={setFolderPath} placeholder="輸入本機影像資料夾路徑" required
                    picker={directoryPicker.available ? { label: "選擇影像資料夾…", onClick: () => void choosePath("dataset"), disabled: busy, pending: directoryPicker.pending } : undefined} />
                  <p className="field-help">圖片路徑只在本機服務中使用，不會傳送到外部伺服器。</p>
                  <label>資料集名稱<input value={datasetName} onChange={(event) => setDatasetName(event.target.value)} placeholder="留空時使用資料夾名稱" /></label>
                  <label className="checkbox-row"><input type="checkbox" checked={recursive} onChange={(event) => setRecursive(event.target.checked)} /><span>包含子資料夾</span></label>
                  <details className="local-source-formats">
                    <summary>掃描格式 · 已選 {imageExtensions.length} 種</summary>
                    <fieldset><legend className="visually-hidden">允許的圖片副檔名</legend>
                      {LOCAL_IMAGE_EXTENSIONS.map((extension) => <label className="checkbox-row" key={extension}>
                        <input type="checkbox" checked={imageExtensions.includes(extension)} onChange={(event) => {
                          const checked = event.target.checked;
                          setImageExtensions((current) => checked ? [...current, extension] : current.filter((value) => value !== extension));
                        }} />{extension.toUpperCase()}
                      </label>)}
                    </fieldset>
                  </details>
                  <button className="quiet-button" type="button" disabled={busy || !folderPath.trim() || !imageExtensions.length}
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
                <button className="primary-button" type="submit" disabled={busy || (sourceMode === "local" ? !folderPath.trim() : sourceMode === "remote" ? !remoteServiceUrl.trim() || !remoteDatasetId : !iwiscTenantId || !iwiscUserId.trim() || !selectedIwiscAntId)}>{sourceMode === "local" ? "建立資料集並開始標注" : sourceMode === "remote" ? "下載資料集並開始標注" : "認領任務並載入影像"} <span>→</span></button>
              </form>
              <div className="source-note"><span>i</span><p>{sourceMode === "local" ? "圖片路徑只在本機服務中使用，不會傳送到外部伺服器。" : sourceMode === "remote" ? "遠端資料會下載至本機工作區，再由本機服務建立資料集。" : "iWISC 只在後端連接外部系統；任務影像下載至本機工作區後再由 React 開啟。"}</p></div>
            </section>
            <section className="card manifest-card"><div className="section-title"><div><h2>最近使用</h2><p>選擇資料集以繼續工作</p></div><span className="count-pill">{manifests.length} 個資料集</span></div>
              {manifests.length === 0 ? <div className="empty-card"><span>▦</span><h3>還沒有資料集</h3><p>{directoryPicker.available ? "選擇影像資料夾後建立第一個工作區。" : "輸入本機資料夾路徑後建立第一個工作區。"}</p></div> : <div className="manifest-list">{manifests.map((item) => <button key={item.manifest_id} className={`manifest-row ${manifestId === item.manifest_id ? "current" : ""}`} onClick={() => chooseManifest(item.manifest_id, true)} disabled={busy} type="button">
                <span className="dataset-file-icon">▧</span><span className="manifest-name"><strong>{item.name}</strong><small>{item.source_type === "folder" ? "本機資料夾" : item.source_type}</small></span><span className="manifest-count">{item.item_count.toLocaleString()} <small>張</small></span><span className="row-arrow">›</span>
              </button>)}</div>}
              {workspace?.manifest_id === manifestId && workspace.items.length > 0 &&
                <ImportedSourcePreview key={manifestId} workspace={workspace} thumbnailRevision={thumbnailRevision} />}
            </section>
          </div> : <div className="labels-layout">
            <section className="card label-config"><div className="section-title"><div><h2>類別設定</h2><p>供 Canvas 標注工具與快速分類使用</p></div></div>
              <label>框選標籤<textarea rows={7} value={labelsText} onChange={(event) => setLabelsText(event.target.value)} placeholder={'scratch\ndent\nstain'} /></label><span className="field-help">每行一個類別名稱。既有多邊形與其他形狀會在編輯矩形框時保留。</span>
              <label>整張圖片分類<textarea rows={5} value={classificationLabelsText} onChange={(event) => setClassificationLabelsText(event.target.value)} placeholder={'OK\nNG\n待確認'} /></label>
              <label>外部標注工具<select value={tool} onChange={(event) => { setTool(event.target.value); setToolExecutable(""); }}><option value="x-anylabeling">X-AnyLabeling</option><option value="labelme">LabelMe</option><option value="isat">ISAT-SAM</option></select></label>
              <label>工具執行檔路徑（選填）<input value={toolExecutable} onChange={(event) => setToolExecutable(event.target.value)} placeholder="留空時使用系統已安裝的工具" /></label>
              <button className="primary-button" disabled={!manifestId || busy} onClick={() => void saveSettings()} type="button">保存工作區設定 <span>→</span></button>
            </section>
            <section className="card label-stats"><div className="section-title"><div><h2>標籤使用狀況</h2><p>{labelAnalysis?.total_items ?? imageCount} 張圖片的掃描結果</p></div><button className="quiet-button" onClick={() => api.labels(manifestId).then(setLabelAnalysis).catch((reason: unknown) => setError(shortError(reason)))} type="button">↻ 重新掃描</button></div>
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
          <div className="workbench-heading"><div><h1>{stage === "workspace" ? "標注工作台" : "審核佇列"}</h1>
            {stage === "workspace" && manifestId && !analysisSlice && <div className="workbench-totals" aria-label="資料集進度">
              <span><strong>{(workspace?.annotated ?? 0).toLocaleString()}</strong> / {imageCount.toLocaleString()} 張已標注</span>
              {imageCount > 0 && <progress aria-label="標注完成度" value={workspace?.annotated ?? 0} max={imageCount} />}
              <span><strong>{allItems.filter((item) => item.has_classification).length.toLocaleString()}</strong> 張已分類</span>
            </div>}
          </div><div className="workbench-actions">
            {pendingAnnotations.length > 0 && <button className="secondary-button continue-annotation" type="button" onClick={continueAnnotation}
              disabled={busy || linkedTaskCompleted} title="清除其他篩選並選取第一張待標注影像">
              {pendingAnnotations.length === 1 ? "標注最後 1 張" : `繼續標注（${pendingAnnotations.length}）`}
            </button>}
            <button className="quiet-button" onClick={() => {
              void refreshWorkspace().then(() => setThumbnailRevision((current) => current + 1));
            }} disabled={!manifestId || busy || dirty} type="button">↻ 重新掃描</button>
            {stage === "workspace" && manifestId && <button className="quiet-button canvas-focus-toggle" aria-pressed={canvasFocus} aria-controls="annotation-workbench" onClick={() => setCanvasFocus((value) => !value)} disabled={busy} type="button">{canvasFocus ? "還原工作台" : "專注畫布"}</button>}
            {stage === "workspace" && manifestId && !canvasFocus && <button className="quiet-button annotation-queue-jump" type="button" onClick={() => {
              itemSidebar.current?.scrollIntoView({ block: "start" });
              itemSidebar.current?.focus({ preventScroll: true });
            }}>影像清單</button>}
            {stage === "review" && manifestId && <button className="quiet-button" type="button" aria-pressed={reviewGallery} disabled={busy}
              onClick={() => void afterSavingAnnotation(() => changeReviewLayout(!reviewGallery), "切換審核版面前無法保存")}>
              {reviewGallery ? "逐張審核" : "縮圖網格"}
            </button>}
          </div></div>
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
              <aside className="item-sidebar card" ref={itemSidebar} aria-label={stage === "review" ? "審核佇列篩選" : "影像佇列"} tabIndex={-1}>
                <div className="item-sidebar-header"><div><h2>{stage === "review" ? "審核清單" : "影像清單"}</h2><span aria-live="polite">{filteredItems.length} 張符合條件</span></div>
                  <div className="queue-header-actions">
                    {search && <button className="icon-button" onClick={() => { setSearch(""); setPage(0); }} aria-label="清除搜尋" type="button">×</button>}
                    {stage === "workspace" && currentItem && <button className="quiet-button annotation-queue-return" onClick={jumpToCanvas} type="button">回到畫布</button>}
                  </div>
                </div>
                <label className="search-box"><span aria-hidden="true">⌕</span><input ref={searchInput} value={search} onChange={(event) => { setSearch(event.target.value); setPage(0); }} placeholder="搜尋檔名或資料夾…" aria-label="搜尋影像名稱或資料夾" aria-keyshortcuts="Control+K Meta+K" /><kbd aria-hidden="true">Ctrl/⌘ K</kbd></label>
                <div className="filter-row"><select aria-label="影像篩選" value={statusFilter} onChange={(event) => changeStatusFilter(event.target.value)}>
                  <option value="all">全部狀態</option>
                  {stage === "workspace" ? <><option value="pending">待標注</option><option value="annotated">已標注</option><option value="unclassified">未分類</option><option value="classified">已分類</option></> : <><option value="review-pending">待審查</option><option value="approved">已核准</option><option value="rejected">已退回</option></>}
                </select><button className="filter-clear" disabled={statusFilter === "all" && classificationFilter === "all" && confidenceFilter === "all" && labelFilter === "all" && reviewObjectFilter === "all" && !search} onClick={clearFilters} type="button">清除</button></div>
                {stage === "workspace" ? <div className="secondary-filters"><select aria-label="分類篩選" value={classificationFilter} onChange={(event) => { setClassificationFilter(event.target.value); setPage(0); }}><option value="all">全部分類</option><option value="unclassified">未分類</option>{availableClasses.map((label) => <option key={label}>{label}</option>)}</select><select aria-label="AI 信心度" value={confidenceFilter} onChange={(event) => { setConfidenceFilter(event.target.value); setPage(0); }}><option value="all">全部信心度</option><option value="legacy-low">最高信心度低於 0.50</option><option value="low">任一框信心度低於 0.50</option></select></div> : <div className="secondary-filters"><select aria-label="標籤篩選" value={labelFilter} onChange={(event) => { setLabelFilter(event.target.value); setPage(0); }}><option value="all">全部標籤</option>{reviewLabels.map((label) => <option key={label}>{label}</option>)}</select>
                  <select aria-label="物件標注篩選" value={reviewObjectFilter} onChange={(event) => { setReviewObjectFilter(event.target.value); setPage(0); }}>
                    <option value="all">全部標注狀態</option><option value="with-objects">有物件標注</option><option value="without-objects">無物件標注</option>
                  </select>
                  <select aria-label="分類篩選" value={classificationFilter} onChange={(event) => { setClassificationFilter(event.target.value); setPage(0); }}>
                    <option value="all">全部分類</option><option value="__any-classified">已分類（任一類別）</option><option value="unclassified">未分類</option>{availableClasses.map((label) => <option key={label}>{label}</option>)}
                  </select>
                </div>}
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
                  return <div className="item-entry" key={item.item_id}>
                    <button className={`item-row ${item.item_id === selectedId ? "selected" : ""}`} aria-current={item.item_id === selectedId ? "true" : undefined} onClick={() => {
                      const narrow = stage === "workspace" && window.matchMedia?.("(max-width: 1023px)").matches;
                      chooseItem(item.item_id, false, narrow);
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
                      </span><span className={`review-chip ${item.review_status ?? "pending"}`}>{item.review_negative ? "負樣本" : stage === "review" ? REVIEW_STATUS_LABELS[item.review_status ?? "pending"] : item.review_status === "approved" ? "已核准" : item.review_status === "rejected" ? "已退回" : item.has_annotation ? "已標注" : "待標注"}</span>
                    </button>
                    {stage === "workspace" && <div className="item-entry-actions">
                      <button className="item-native-open" aria-label={`在 ${toolName} 開啟`} aria-describedby={rowDescription} title={`在 ${toolName} 開啟 ${imageDisplayName(item)}`}
                        disabled={busy || linkedTaskCompleted} onClick={() => void launchTool(item.item_id)} type="button"><span aria-hidden="true">↗</span></button>
                      <button className="item-ai-preview" aria-label="AI 預標注" aria-describedby={rowDescription} title={`AI 預標注 ${imageDisplayName(item)}`}
                        disabled={busy || linkedTaskCompleted} onClick={() => previewQueue({ scope: "single", itemIds: [item.item_id] })} type="button"><span aria-hidden="true">AI</span></button>
                    </div>}
                  </div>;
                })}{visibleItems.length === 0 && <div className="list-empty"><span>⌕</span><p>沒有符合條件的影像</p><button className="text-action" onClick={clearFilters} type="button">清除全部篩選</button></div>}</div>}
                <div className="pagination"><button disabled={listPage === 0} onClick={() => setPage(listPage - 1)} aria-label="上一頁" type="button">‹</button><span>{listPage + 1} / {pageCount}</span><button disabled={listPage >= pageCount - 1} onClick={() => setPage(listPage + 1)} aria-label="下一頁" type="button">›</button></div>
              </aside>

              {stage === "review" && reviewGallery ? <div className="gallery-content">
                <ReviewGallery manifestId={manifestId} items={visibleItems} selectedId={selectedId}
                  thumbnailRevision={thumbnailRevision} busy={busy} readOnly={linkedTaskCompleted}
                  onSelect={openGalleryDetail} onReview={(itemId, status) => void updateReview(status, false, itemId)}
                  renderDetail={(showOverlay, setShowOverlay) => galleryDetail && <ReviewGalleryDetail key={galleryDetail.item_id} item={galleryDetail}
                    annotation={selectedDetailReady ? detail?.annotation : undefined} imageUrl={selectedDetailReady ? imageUrl : ""}
                    showOverlay={showOverlay} onShowOverlay={setShowOverlay} note={selectedDetailReady ? reviewComment : ""} busy={busy}
                    loading={(!selectedDetailReady || !imageUrl) && !error} canReview={reviewReady && !busy}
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
                {currentItem && detail && selectedDetailReady ? <>
                  <div className="image-header">
                    <div className="image-heading-info"><div className="crumbs" title={imageDisplayName(currentItem)}>{currentItem.relative_folder && <span className="image-folder">{currentItem.relative_folder}/</span>}<strong>{currentItem.name}</strong></div><div className="image-meta"><span>{currentItem.width ?? "—"} × {currentItem.height ?? "—"} px</span><span>{detail.annotation.shapes.length} 個圖形</span><span className={`save-state ${dirty ? "unsaved" : ""}`} aria-live="polite">{annotationSaveInFlight.current ? "保存中…" : dirty ? "尚未儲存" : "已同步"}</span></div></div>
                    <div className="image-header-actions">
                      <div className="image-navigator" role="group" aria-label="切換影像">
                        <button className="quiet-button" aria-label="上一張影像" aria-keyshortcuts={stage === "workspace" ? "P PageUp" : undefined} title={stage === "workspace" ? "上一張 · P" : "上一張"} disabled={busy || !previousItem}
                          onClick={() => chooseItem(previousItem?.item_id ?? "")} type="button">‹{stage === "workspace" && <kbd aria-hidden="true">P</kbd>}</button>
                        <span aria-live="polite" title={selectedQueueIndex < 0 ? "目前圖片不在篩選結果中" : undefined}>
                          {selectedQueueIndex < 0 ? "篩選之外" : `${selectedQueueIndex + 1} / ${filteredItems.length}`}
                        </span>
                        <button className="quiet-button" aria-label="下一張影像" aria-keyshortcuts={stage === "workspace" ? "N PageDown" : undefined} title={stage === "workspace" ? `${dirty ? "保存後開啟下一張" : "下一張"} · N\n下一張待標注 · Shift+N` : "下一張"} disabled={busy || !nextItem}
                          onClick={() => chooseItem(nextItem?.item_id ?? "")} type="button">{stage === "workspace" && <kbd aria-hidden="true">N</kbd>}›</button>
                      </div>
                      <button className="quiet-button" aria-label={`外部工具 · ${TOOL_NAMES[tool] ?? tool} 開啟目前影像`} onClick={() => void launchTool()} disabled={busy || linkedTaskCompleted} type="button">↗ {TOOL_NAMES[tool] ?? "外部工具"}</button>
                      <button className="primary-button compact-button" aria-keyshortcuts="Control+S Meta+S" title="保存標注 · Ctrl／⌘＋S" onClick={saveFromEditor} disabled={!dirty || busy || linkedTaskCompleted} type="button">保存標注</button>
                    </div>
                  </div>
                  <AnnotationCanvas key={`${selectedId}-${canvasRevision}`} itemKey={selectedId} imageUrl={imageUrl} annotation={detail.annotation} labels={canvasLabels} studio={stage === "workspace"}
                    objectListTarget={stage === "workspace" && !canvasFocus ? objectListTarget : undefined}
                    initialLabel={activeClassByManifest.current.get(manifestId)} onActiveLabelChange={(label) => activeClassByManifest.current.set(manifestId, label)}
                    takeInitialFocus={() => {
                      if (stage !== "workspace" || resumeCanvasFor.current !== selectedId) return false;
                      resumeCanvasFor.current = "";
                      return true;
                    }}
                    suggestionShapes={currentModelOverlay?.shapes} suggestionDemo={currentModelOverlay?.demo} readOnly={linkedTaskCompleted || busy} readOnlyMessage={busy && !linkedTaskCompleted ? "正在處理，請稍候。" : undefined}
                    onChange={(annotation) => { setDetail((current) => current ? { ...current, annotation } : current); setDirty(true); }} />
                </> : <div className="empty-canvas"><span aria-hidden="true">▧</span><p>{scopedItems.length ? "選擇一張影像以開始" : analysisSlice ? "切片中沒有可用影像" : "這個資料集目前沒有可用圖片"}</p></div>}
              </section>

              <aside className={`inspector-column${stage === "workspace" ? " card annotation-inspector" : ""}`} aria-label={stage === "workspace" ? "標注檢查器" : "審核設定"}>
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
                    <div className="annotation-inspector-objects" ref={setObjectListTarget} />
                    {!selectedDetailReady && <p className="inspector-empty">選擇影像後檢視物件。</p>}
                    <section className="inspector-card classification-card" ref={classificationCard} aria-labelledby="classification-title" tabIndex={0}>
                      <div className="inspector-title"><h2 id="classification-title">影像分類</h2>{Boolean(workspace?.classification_labels.length) && <span title="在畫布上按 Shift 加數字鍵可分類整張影像。聚焦此區時也可直接按數字鍵。">Shift + 1–9</span>}</div>
                      <label className="field-label"><span className="visually-hidden">分類結果</span><select value={classification} onChange={(event) => void saveClassification(event.target.value)} disabled={!selectedDetailReady || busy || linkedTaskCompleted}><option value="">尚未分類</option>{(workspace?.classification_labels ?? []).map((label) => <option key={label}>{label}</option>)}{classification && !workspace?.classification_labels.includes(classification) && <option>{classification}</option>}</select></label>
                      <div className="quick-labels">{(workspace?.classification_labels ?? []).slice(0, 9).map((label, index) => <button className={classification === label ? "active" : ""} key={label} onClick={() => void saveClassification(label)} title={`Shift+${index + 1} 分類整張影像`} aria-keyshortcuts={`${index + 1} Shift+${index + 1}`} disabled={!selectedDetailReady || busy || linkedTaskCompleted} type="button">{label}<kbd aria-hidden="true">{index + 1}</kbd></button>)}</div>
                      {Boolean(workspace?.classification_labels.length) && <label className="checkbox-row classification-advance"><input type="checkbox" checked={classificationAutoAdvance} disabled={busy || linkedTaskCompleted} onChange={(event) => {
                        setClassificationAutoAdvance(event.target.checked);
                        localStorage.setItem(CLASSIFICATION_ADVANCE_KEY, String(event.target.checked));
                      }} /><span>分類後開啟下一張</span></label>}
                    </section>
                  </div>
                  <div className="annotation-inspector-panel" id="inspector-panel-model" role="tabpanel" aria-labelledby="inspector-tab-model" hidden={inspector !== "model"}>
                  <ModelPanel key={manifestId} manifestId={manifestId} selectedId={selectedDetailReady ? selectedId : ""} items={filteredItems} datasetItems={allItems} labels={workspace?.labels ?? []} classificationLabels={workspace?.classification_labels ?? []}
                    busy={busy || workspace?.manifest_id !== manifestId} dirty={dirty} readOnly={linkedTaskCompleted} setBusy={setBusy}
                    queuePreviewRequest={queuePreviewRequest?.manifestId === manifestId ? queuePreviewRequest : null}
                    onQueuePreviewHandled={() => setQueuePreviewRequest(null)}
                    onApplied={async () => { markReviewConfirmed(false); await refreshWorkspace(); }} onSelectItem={(itemId) => void chooseItem(itemId)} onOverlayChange={setModelOverlay} />
                  </div>
                  <div className="annotation-inspector-panel" id="inspector-panel-settings" role="tabpanel" aria-labelledby="inspector-tab-settings" hidden={inspector !== "settings"}>
                  <section className="inspector-card settings-mini">
                    <div className="inspector-title"><h2>標注設定</h2></div>
                    <label className="field-label workbench-layout-setting">清單與畫布版面
                      <select value={workbenchLayout} onChange={(event) => {
                        const next = event.target.value;
                        setWorkbenchLayout(next);
                        localStorage.setItem(WORKBENCH_LAYOUT_KEY, next);
                      }}>
                        <option value="image">大圖</option>
                        <option value="standard">標準（1:2）</option>
                        <option value="balanced">並排（1:1）</option>
                      </select>
                    </label>
                    <label className="checkbox-row"><input type="checkbox" checked={annotationAutoAdvance}
                      onChange={(event) => changeAnnotationAdvance(event.target.checked)} /><span>保存標注後開啟下一張</span></label>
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
                    <div className="preflight-grid" role="status">
                      <div className="preflight-metric"><span className="metric-icon blue" aria-hidden="true">▧</span><div><small>{exportApprovedOnly ? "已核准影像" : "總圖片"}</small><strong>{exportScope.total_items}</strong></div></div>
                      <div className="preflight-metric"><span className="metric-icon mint" aria-hidden="true">✓</span><div><small>{exportPolicy === "streamlit" ? "來源範圍" : "符合所選格式"}</small><strong>{exportScope.included_items}</strong></div></div>
                      <div className="preflight-metric"><span className="metric-icon amber" aria-hidden="true">◷</span><div><small>{exportPolicy === "streamlit" ? "待標注" : "未納入"}</small><strong>{exportPolicy === "streamlit" ? exportConfirmationCount : exportScope.excluded_items}</strong></div></div>
                      <div className="preflight-metric"><span className="metric-icon violet" aria-hidden="true">◇</span><div><small>已審核負樣本</small><strong>{exportScope.negative_items}</strong></div></div>
                    </div>
                    {!exportScope.included_items && <p className="inline-warning">{exportApprovedOnly && !exportScope.total_items
                      ? "目前沒有已核准的影像。完成審核後，請重新檢查。"
                      : "所選格式目前沒有可匯出的影像。完成標注、分類或審核後，請重新檢查。"}</p>}
                    {exportScope.excluded_items > 0 &&
                      <details className="export-exclusions">
                        <summary>查看排除原因</summary>
                        <ul>{Object.entries(exportScope.excluded_by_reason).map(([reason, count]) => <li key={reason}>{count} 張 · {EXPORT_EXCLUSION[reason] ?? reason}</li>)}</ul>
                        {exportScope.excluded_examples.length > 0 && <p>例如 {exportScope.excluded_examples.map((item) => item.name).join("、")}</p>}
                      </details>}
                    {exportScope.included_items > 0 && exportConfirmationCount > 0 && <label className="partial-warning">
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
                <button className="primary-button export-button" type="button" onClick={() => void exportDataset()} disabled={busy || !exportScope?.included_items}>檢查並開始匯出 <span>→</span></button>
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
