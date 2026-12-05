import { useEffect, useRef, useState, type DragEvent } from "react";
import { api } from "./api";
import { isNativeAppHost, pickModelFile, pickPythonInterpreter, pickPythonScript, supportsNativeFolderPicker } from "./host";
import { MODEL_BATCH_SIZE, mergeModelLabelMapping, modelApplyRequest, modelRowCanApply, proposedLabels, type ModelApplyResult, type ModelOverlay, type ModelPreview, type ModelPreviewRequest, type ModelSetup, type ModelTask, type PreviewItem, type QueueModelPreviewRequest } from "./modelPreview";
import { forgetModel, readRecentModels, recentModelKey, rememberModel } from "./recentModels";
import pythonExample from "./samples/annotation_adapter.py?raw";
import classificationExample from "./samples/classification_adapter.py?raw";
import type { Item } from "./types";
import "./model-inspector.css";

type Props = {
  manifestId: string;
  selectedId: string;
  items: Item[];
  datasetItems: readonly Pick<Item, "item_id">[];
  labels: string[];
  classificationLabels: string[];
  busy: boolean;
  dirty: boolean;
  readOnly: boolean;
  setBusy: (value: boolean) => void;
  queuePreviewRequest: QueueModelPreviewRequest | null;
  onQueuePreviewHandled: () => void;
  onApplied: () => Promise<void>;
  onSelectItem: (itemId: string) => void;
  onOverlayChange: (value: ModelOverlay | null) => void;
};

const STATUS = { ready: "可套用", empty: "無預測", skipped: "已略過", error: "失敗" };
const EXAMPLE_URL = `data:text/plain;charset=utf-8,${encodeURIComponent(pythonExample)}`;
const CLASSIFICATION_EXAMPLE_URL = `data:text/plain;charset=utf-8,${encodeURIComponent(classificationExample)}`;
const PROVIDER_NAMES = { yolo: "YOLO", classifier: "PyTorch", python: "Python" };
const PROVIDER_FILE_PURPOSES = { yolo: "model", classifier: "classifier", python: "script" } as const;
type PreviewStatus = PreviewItem["status"];
type DatasetRunControl = { stopRequested: boolean; departed: boolean };
type DatasetRunReport = {
  total: number;
  processed: number;
  applied: number;
  skipped: number;
  unmapped: number;
  errors: number;
  examples: string[];
  status: "running" | "stopping" | "complete" | "stopped" | "interrupted";
};
const DATASET_RUN_STATUS = { running: "處理中", stopping: "正在停止", complete: "已處理全資料集", stopped: "已停止", interrupted: "執行中斷" };
const DATASET_RUN_EXAMPLES = 8;

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : "本機推論服務發生錯誤。";
}

export function ModelPanel({ manifestId, selectedId, items, datasetItems, labels, classificationLabels, busy, dirty, readOnly, setBusy, queuePreviewRequest, onQueuePreviewHandled, onApplied, onSelectItem, onOverlayChange }: Props) {
  const [provider, setProvider] = useState<ModelSetup["provider"]>("yolo");
  const [task, setTask] = useState<ModelTask>("detection");
  const [modelPath, setModelPath] = useState("");
  const [modelName, setModelName] = useState("");
  const [scriptPath, setScriptPath] = useState("");
  const [scriptName, setScriptName] = useState("");
  const [pythonPath, setPythonPath] = useState("");
  const [recentModels, setRecentModels] = useState(readRecentModels);
  const [environmentOpen, setEnvironmentOpen] = useState(false);
  const [trusted, setTrusted] = useState(false);
  const [confidence, setConfidence] = useState(0.25);
  const [existingPolicy, setExistingPolicy] = useState<ModelPreviewRequest["existing"]>("skip");
  const [includeApproved, setIncludeApproved] = useState(false);
  const [scope, setScope] = useState<"single" | "filtered" | "page">("single");
  const [queuePageIds, setQueuePageIds] = useState<string[]>([]);
  const [batchPage, setBatchPage] = useState(0);
  const [preview, setPreview] = useState<ModelPreview | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  const [showMapping, setShowMapping] = useState(false);
  const [previewFilter, setPreviewFilter] = useState<PreviewStatus | "all">("all");
  const [verification, setVerification] = useState<{ key: string; level: "checked" | "tested" } | null>(null);
  const [dragging, setDragging] = useState(false);
  const [mapping, setMapping] = useState(() => new Map<string, string | null>());
  const [checkedIds, setCheckedIds] = useState<string[]>([]);
  const [result, setResult] = useState<ModelApplyResult | null>(null);
  const [datasetRun, setDatasetRun] = useState<DatasetRunReport | null>(null);
  const [progress, setProgress] = useState("");
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const operation = useRef(false);
  const datasetControl = useRef<DatasetRunControl | null>(null);
  const handledQueuePreview = useRef<QueueModelPreviewRequest | null>(null);
  const modelInput = useRef<HTMLInputElement>(null);
  const pythonInput = useRef<HTMLInputElement>(null);
  const panelHeading = useRef<HTMLHeadingElement>(null);
  const previewHeading = useRef<HTMLHeadingElement>(null);
  const previewButton = useRef<HTMLButtonElement>(null);
  const providerInput = useRef<HTMLSelectElement>(null);

  const batchCount = Math.max(1, Math.ceil(items.length / MODEL_BATCH_SIZE));
  const page = Math.min(batchPage, batchCount - 1);
  const batchItems = items.slice(page * MODEL_BATCH_SIZE, (page + 1) * MODEL_BATCH_SIZE);
  const previewIds = scope === "single" ? (selectedId ? [selectedId] : [])
    : scope === "page" ? queuePageIds : batchItems.map((item) => item.item_id);
  const selectedRows = preview?.items.filter((item) => checkedIds.includes(item.item_id)) ?? [];
  const unresolved = new Set(selectedRows.flatMap(proposedLabels).filter((label) => !mapping.has(label)));
  const replacingObjects = preview?.existing === "replace" && preview.task === "detection";
  const applyRows = preview ? selectedRows.filter((item) => modelRowCanApply(preview, item, mapping)) : [];
  const activeRow = preview?.items.find((item) => item.item_id === selectedId && item.status === "ready");
  const retryIds = [...(preview?.items ?? []), ...(result?.items ?? [])]
    .filter((item) => item.status === "error").map((item) => item.item_id);
  const isPython = provider === "python";
  const classifies = task === "classification";
  const classificationPreview = (preview?.task ?? task) === "classification" && !preview?.demo;
  const targetLabels = classificationPreview ? classificationLabels : labels;
  const source = (isPython ? scriptPath : modelPath).trim();
  const configuredName = isPython ? scriptName : modelName;
  const sourceName = configuredName || source.split(/[\\/]/).at(-1) || source;
  const profile = { provider, task, source, name: configuredName, pythonPath: isPython ? pythonPath.trim() : "", confidence };
  const currentProfileKey = recentModelKey(profile);
  const recentKey = recentModels.some((entry) => recentModelKey(entry) === currentProfileKey) ? currentProfileKey : "";
  const sourceVerification = verification?.key === currentProfileKey ? verification.level : undefined;
  const sourceState = isPython && !trusted ? "untrusted" : sourceVerification ? "verified" : "selected";
  const setup: ModelSetup = isPython
    ? { provider, task, script_path: source, model_name: scriptName || undefined, python_path: profile.pythonPath }
    : { provider, task, model_path: source, model_name: modelName || undefined };
  const canRun = Boolean(source && (!isPython || trusted));
  const predictionOptions = {
    ...setup,
    ...(isPython ? { trust_local_script: trusted } : {}),
    confidence,
    existing: existingPolicy,
    ...(includeApproved && existingPolicy === "replace" ? { include_approved: true } : {}),
  };
  const previewBlocker = dirty ? "先保存目前標注，即可執行或套用預測。"
    : !source ? isPython ? "匯入 Python 檔案或輸入原始路徑。" : "匯入模型檔或輸入本機路徑。"
    : !canRun ? "確認信任腳本後即可試跑。"
    : !previewIds.length ? "請選擇要預覽的影像。"
    : "";
  const previewCounts = { ready: 0, empty: 0, skipped: 0, error: 0 };
  const readyIds: string[] = [];
  for (const item of preview?.items ?? []) {
    previewCounts[item.status]++;
    if (item.status === "ready") readyIds.push(item.item_id);
  }
  const filteredPreviewItems = preview?.items.filter((item) => previewFilter === "all" || item.status === previewFilter);
  const applyBlocker = dirty ? "保存目前標注後即可套用。"
    : unresolved.size ? `請對應或略過 ${unresolved.size} 個未對應類別。`
    : !readyIds.length ? "本批沒有可套用的建議。"
    : !checkedIds.length ? "請勾選要套用的影像。"
    : !applyRows.length ? "已略過所選影像的所有預測類別。"
    : "";

  useEffect(() => {
    const target = previewHeading.current;
    if (!target) return;
    target.focus();
  }, [preview?.preview_id]);

  useEffect(() => {
    const stopOnDeparture = () => {
      const run = datasetControl.current;
      if (run) run.stopRequested = true;
    };
    window.addEventListener("pagehide", stopOnDeparture);
    return () => {
      stopOnDeparture();
      if (datasetControl.current) datasetControl.current.departed = true;
      window.removeEventListener("pagehide", stopOnDeparture);
    };
  }, []);

  useEffect(() => {
    if (!activeRow || result || classificationPreview) {
      onOverlayChange(null);
      return;
    }
    const shapes = activeRow.predictions.flatMap((shape) => {
      if (preview?.demo) return [shape];
      const label = mapping.get(shape.label);
      return label === null ? [] : [{ ...shape, label: label ?? shape.label }];
    });
    onOverlayChange({ manifestId, itemId: activeRow.item_id, shapes, demo: preview?.demo });
    return () => onOverlayChange(null);
  }, [activeRow, classificationPreview, manifestId, mapping, onOverlayChange, preview?.demo, result]);

  function clearPreview(clearMapping = false) {
    setPreview(null);
    setResult(null);
    setCheckedIds([]);
    setError("");
    setNotice("");
    setPreviewFilter("all");
    setShowMapping(false);
    if (clearMapping) setMapping(new Map());
  }

  async function perform(message: string, action: () => Promise<void>) {
    if (operation.current || busy || readOnly) return;
    operation.current = true;
    setBusy(true);
    setProgress(message);
    setError("");
    try {
      await action();
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setProgress("");
      setBusy(false);
      operation.current = false;
    }
  }

  async function pickModel() {
    try {
      const currentPath = isPython ? scriptPath : modelPath;
      const selected = isNativeAppHost()
        ? await api.pickLocalFile(PROVIDER_FILE_PURPOSES[provider], currentPath)
        : await (isPython ? pickPythonScript(currentPath) : pickModelFile(currentPath, provider === "classifier"));
      if (selected === null) return;
      clearPreview(true);
      if (!isPython) {
        setModelPath(selected);
        setModelName("");
      } else {
        setScriptPath(selected);
        setScriptName("");
        setTrusted(false);
      }
    } catch (reason) {
      setError(errorMessage(reason));
    }
  }

  async function uploadModel(file?: File) {
    if (!file) return;
    clearPreview(true);
    await perform("匯入模型檔…", async () => {
      const stored = await api.uploadLocalModel(file);
      setModelPath(stored.model_ref);
      setModelName(stored.name);
      setNotice(`本機模型 ${stored.name} 已保存至 ANnoTation App data`);
    });
    if (modelInput.current) modelInput.current.value = "";
  }

  async function uploadPython(file?: File) {
    if (!file) return;
    if (pythonInput.current) pythonInput.current.value = "";
    await perform("正在匯入 Python 腳本…", async () => {
      const stored = await api.uploadPythonScript(file);
      clearPreview(true);
      setScriptPath(stored.script_ref);
      setScriptName(stored.name);
      setTrusted(false);
      setNotice(`已匯入 ${stored.name}。確認信任此腳本後即可試跑。`);
    });
  }

  function dropSource(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    setDragging(false);
    if (busy || readOnly) return;
    const { files } = event.dataTransfer;
    if (!files.length) return;
    if (files.length > 1) {
      setError("請一次拖放一個檔案。");
      return;
    }
    const file = files[0];
    if (isPython) void uploadPython(file);
    else void uploadModel(file);
  }

  function changePythonEnvironment(path: string) {
    setPythonPath(path);
    setTrusted(false);
    clearPreview(true);
  }

  async function choosePythonEnvironment() {
    try {
      const path = isNativeAppHost()
        ? await api.pickLocalFile("interpreter", pythonPath || undefined)
        : await pickPythonInterpreter(pythonPath || undefined);
      if (path !== null) changePythonEnvironment(path);
    } catch (reason) {
      setError(errorMessage(reason));
    }
  }

  function openRecentModel(key: string) {
    const selected = recentModels.find((entry) => recentModelKey(entry) === key);
    if (!selected) return;
    clearPreview(true);
    setProvider(selected.provider);
    setTask(selected.provider === "classifier" ? "classification" : selected.task ?? "detection");
    if (selected.provider === "python") {
      setScriptPath(selected.source);
      setScriptName(selected.source.startsWith("local-script:") ? selected.name : "");
      setPythonPath(selected.pythonPath);
      setEnvironmentOpen(Boolean(selected.pythonPath));
    } else {
      setModelPath(selected.source);
      setModelName(selected.source.startsWith("local-model:") ? selected.name : "");
    }
    setConfidence(selected.confidence);
    if (scope !== "page") setScope("single");
    setExistingPolicy("skip");
    setIncludeApproved(false);
    setTrusted(false);
    setNotice(`已載入 ${selected.name} 的設定。`);
  }

  async function checkSetup() {
    setNotice("");
    await perform("正在檢查模型設定…", async () => {
      setVerification(null);
      const check = await api.checkModelSetup(setup);
      setVerification({ key: currentProfileKey, level: "checked" });
      setNotice(check.message);
    });
  }

  async function showDemo() {
    if (!selectedId || dirty) return;
    clearPreview();
    await perform("正在載入操作範例…", async () => {
      const value = await api.demoModelPreview(manifestId, selectedId);
      setShowSettings(false);
      setPreview(value);
    });
  }

  function closePreview() {
    clearPreview();
    requestAnimationFrame(() => {
      if (previewButton.current && !previewButton.current.disabled) previewButton.current.focus();
      else providerInput.current?.focus();
    });
  }

  async function runPreview(itemIds: string[]) {
    if (!canRun || dirty || !itemIds.length) return;
    clearPreview();
    await perform(`正在預覽 ${itemIds.length} 張影像…`, async () => {
      const value = await api.previewModel(manifestId, { ...predictionOptions, item_ids: itemIds });
      if (value.items.some((item) => item.status === "ready" || item.status === "empty")) {
        setRecentModels(rememberModel({ ...profile, name: value.model_name }));
        setVerification({ key: currentProfileKey, level: "tested" });
      }
      const configuredLabels = (value.task ?? task) === "classification" ? classificationLabels : labels;
      const next = mergeModelLabelMapping(value.labels, mapping, configuredLabels);
      setMapping(next);
      setShowMapping(value.labels.some((label) => !next.has(label)));
      setCheckedIds(value.items.filter((item) => item.status === "ready").map((item) => item.item_id));
      setShowSettings(false);
      setPreview(value);
    });
  }

  useEffect(() => {
    if (!queuePreviewRequest || handledQueuePreview.current === queuePreviewRequest || busy || readOnly) return;
    handledQueuePreview.current = queuePreviewRequest;
    onQueuePreviewHandled();
    setScope(queuePreviewRequest.scope);
    if (queuePreviewRequest.scope === "page") setQueuePageIds(queuePreviewRequest.itemIds);
    setBatchPage(0);
    panelHeading.current?.focus();
    if (canRun && !dirty) void runPreview(queuePreviewRequest.itemIds);
    else {
      clearPreview();
      setShowSettings(true);
    }
  });

  async function applyPreview() {
    if (!preview || preview.demo || result || dirty || unresolved.size || !applyRows.length) return;
    const approvedCount = applyRows.filter((item) => item.overwrites_approved).length;
    const approvedWarning = approvedCount ? `其中 ${approvedCount} 張已核准，套用後會重新列為待審查。` : "";
    const requiresConfirmation = replacingObjects || approvedCount > 0;
    const operation = replacingObjects ? "並覆蓋既有物件標注？無預測時會清除框選。"
      : "並更換整張影像分類？原有圖形和其他標注資訊會保留。";
    if (requiresConfirmation && !window.confirm(`套用到 ${applyRows.length} 張影像${operation}原標注會保存在本機備份。${approvedWarning}`)) return;
    await perform("套用模型建議…", async () => {
      const value = await api.applyModel(manifestId, modelApplyRequest(preview, applyRows, mapping));
      setResult(value);
      if (value.applied > 0) await onApplied();
    });
  }

  function stopDatasetRun() {
    const run = datasetControl.current;
    if (!run) return;
    run.stopRequested = true;
    setDatasetRun((current) => current && { ...current, status: "stopping" });
  }

  async function runDataset() {
    if (!canRun || dirty || busy || readOnly || operation.current || !datasetItems.length) return;
    const ids = datasetItems.map((item) => item.item_id);
    const overwrite = existingPolicy === "replace" ? classifies
      ? "既有分類會先備份再更換。原有圖形會保留。"
      : "既有物件標注會先備份再覆蓋。沒有預測時可能清空既有框選。"
      : existingPolicy === "append" ? "只會追加不重複的物件標注。" : "會略過已有標注或分類的影像。";
    const approvals = includeApproved && existingPolicy === "replace"
      ? "已核准影像也會先備份，套用後重新列為待審查。" : "會保留已核准的影像。";
    if (!window.confirm([
      `對整個資料集的 ${ids.length} 張影像執行並套用 AI 預標注？目前篩選條件不影響範圍。`,
      overwrite, approvals, "會略過含未對應模型類別的影像。停止時已完成的批次會保留。",
    ].join("\n"))) return;

    clearPreview();
    const control = { stopRequested: false, departed: false };
    datasetControl.current = control;
    const report: DatasetRunReport = {
      total: ids.length, processed: 0, applied: 0, skipped: 0, unmapped: 0, errors: 0, examples: [], status: "running",
    };
    setDatasetRun({ ...report });
    await perform("正在準備整個資料集的推論…", async () => {
      let recordedModel = false;
      let awaitingApply = false;
      try {
        for (let offset = 0; offset < ids.length && !control.stopRequested; offset += MODEL_BATCH_SIZE) {
          const batchIds = ids.slice(offset, offset + MODEL_BATCH_SIZE);
          const batch = `${Math.floor(offset / MODEL_BATCH_SIZE) + 1} / ${Math.ceil(ids.length / MODEL_BATCH_SIZE)}`;
          setProgress(`正在預覽第 ${batch} 批影像…`);
          const value = await api.previewModel(manifestId, { ...predictionOptions, item_ids: batchIds });
          if (control.stopRequested) break;
          if (value.items.length !== batchIds.length || value.items.some((item, index) => item.item_id !== batchIds[index])) {
            throw new Error("本機服務未回傳完整的批次資料。請重新掃描資料集後再試。");
          }
          if (!recordedModel && value.items.some((item) => item.status === "ready" || item.status === "empty")) {
            recordedModel = true;
            setRecentModels(rememberModel({ ...profile, name: value.model_name }));
            setVerification({ key: currentProfileKey, level: "tested" });
          }
          const targets = (value.task ?? task) === "classification" ? classificationLabels : labels;
          const mapped = mergeModelLabelMapping(value.labels, mapping, targets);
          const unmapped = new Map<string, string>();
          for (const item of value.items) {
            if (item.status !== "ready") continue;
            const missing = [...new Set(proposedLabels(item))].filter((label) => !mapped.has(label));
            if (missing.length) unmapped.set(item.item_id, `${item.name} · 未對應 ${missing.join("、")}`);
          }
          const rows = value.items.filter((item) => !unmapped.has(item.item_id) && modelRowCanApply(value, item, mapped));
          const errors = value.items.filter((item) => item.status === "error");
          let applied: ModelApplyResult | undefined;
          if (rows.length) {
            setProgress(`正在套用第 ${batch} 批影像…`);
            awaitingApply = true;
            applied = await api.applyModel(manifestId, modelApplyRequest(value, rows, mapped));
            awaitingApply = false;
          }
          report.processed += batchIds.length;
          report.applied += applied?.applied ?? 0;
          report.skipped += batchIds.length - rows.length - errors.length - unmapped.size + (applied?.skipped ?? 0);
          report.unmapped += unmapped.size;
          report.errors += errors.length + (applied?.errors ?? 0);
          report.examples = [
            ...report.examples, ...unmapped.values(),
            ...[...errors, ...(applied?.items.filter((item) => item.status === "error") ?? [])]
              .map((item) => `${item.name} · ${item.message || "執行失敗"}`),
          ].slice(0, DATASET_RUN_EXAMPLES);
          if (!control.departed) setDatasetRun({ ...report, status: control.stopRequested ? "stopping" : "running" });
        }
        if (!control.departed) setDatasetRun({ ...report, status: report.processed === report.total ? "complete" : "stopped" });
      } catch (reason) {
        if (!control.departed) {
          setDatasetRun({ ...report, status: "interrupted" });
          throw new Error(awaitingApply ? `${errorMessage(reason)}。本批寫入狀態未確認，請檢查已保存的標注。` : errorMessage(reason));
        }
      } finally {
        datasetControl.current = null;
        if (!control.departed && (report.applied || awaitingApply)) await onApplied();
      }
    });
  }

  return <section className="card inspector-card model-panel" aria-labelledby="model-panel-title" aria-busy={Boolean(progress)}>
    <div className="model-panel-heading">
      <h2 id="model-panel-title" ref={panelHeading} tabIndex={-1}>AI 預標注</h2>
      {!source && !classifies && !preview && <button className="text-action model-demo-trigger" type="button" disabled={busy || readOnly || !selectedId || dirty} onClick={() => void showDemo()}>試看一張範例</button>}
    </div>
    {source && <div className="model-source-summary" data-state={sourceState}>
      <span className="model-source-dot" aria-hidden="true" />
      <div>
        <strong title={sourceName}>{sourceName}</strong>
        <small>{PROVIDER_NAMES[provider]} · {classifies ? "整張分類" : "框選與分割"}{sourceState === "untrusted" ? " · 待確認信任" : ""}</small>
      </div>
      {sourceVerification && <span className="model-source-verification">{sourceVerification === "tested" ? "推論已驗證" : "來源已檢查"}</span>}
    </div>}
    {preview && !preview.demo && <button className="quiet-button model-settings-toggle" type="button" disabled={busy} aria-expanded={showSettings} aria-controls="model-fields" onClick={() => setShowSettings((current) => !current)}>
      {showSettings ? "收合推論設定" : "調整推論設定"}
    </button>}
    <fieldset id="model-fields" className="model-fields" hidden={Boolean(preview) && !showSettings} disabled={busy || readOnly}>
      <legend className="visually-hidden">本機模型設定</legend>
      {recentModels.length > 0 && <div className="model-recent">
        <label className="field-label">最近使用的模型<select aria-label="最近使用的模型" value={recentKey} onChange={(event) => openRecentModel(event.target.value)}>
          <option value="">選擇先前試跑的模型</option>
          {recentModels.map((entry) => <option key={recentModelKey(entry)} value={recentModelKey(entry)}>
            {entry.name} · {PROVIDER_NAMES[entry.provider]}{entry.task === "classification" ? " · 整張分類" : ""}{entry.pythonPath ? ` · ${entry.pythonPath.replace(/\\/g, "/").split("/").slice(-3, -2).join("") || "自訂環境"}` : ""}
          </option>)}
        </select></label>
        {recentKey && <button className="text-action" type="button" onClick={() => setRecentModels(forgetModel(recentKey))}>從最近使用移除</button>}
      </div>}
      <div className="model-route-fields">
        <label className="field-label">模型來源<select ref={providerInput} aria-label="模型來源" value={provider} onChange={(event) => {
          const next = event.target.value as ModelSetup["provider"];
          if (provider !== "python" && next !== "python") {
            setModelPath("");
            setModelName("");
          }
          setProvider(next);
          if (next === "classifier") setTask("classification");
          setExistingPolicy("skip");
          setIncludeApproved(false);
          setTrusted(false);
          clearPreview(true);
        }}><option value="yolo">Ultralytics YOLO</option><option value="classifier">PyTorch 分類器</option><option value="python">自訂 Python</option></select></label>
        {provider !== "classifier" && <label className="field-label">推論類型<select aria-label="推論類型" value={task} onChange={(event) => {
          setTask(event.target.value as ModelTask);
          setExistingPolicy("skip");
          setIncludeApproved(false);
          clearPreview(true);
        }}><option value="detection">框選與分割</option><option value="classification">整張圖片分類</option></select></label>}
      </div>
      <div className="model-file-drop" data-dragging={dragging} data-configured={Boolean(source)}
        onDragOver={(event) => {
          event.preventDefault();
          if (!busy && !readOnly && event.dataTransfer.types.includes("Files")) setDragging(true);
        }}
        onDragLeave={(event) => {
          if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
          setDragging(false);
        }}
        onDrop={dropSource}>
        <button className="secondary-button model-import-source" type="button" onClick={() => (isPython ? pythonInput : modelInput).current?.click()}>
          <span aria-hidden="true" className="model-import-icon">↑</span>
          {isPython ? "匯入 Python 檔案…" : "匯入本機模型檔…"}
        </button>
        <span className="model-drop-help">可拖放檔案</span>
      </div>
      {!isPython ? <>
        <div className="model-actions">
          {supportsNativeFolderPicker() && <button className="quiet-button" type="button" onClick={() => void pickModel()}>選擇模型檔案…</button>}
        </div>
        <input ref={modelInput} aria-label={provider === "classifier" ? "匯入本機 PyTorch 分類模型" : "匯入本機 YOLO 模型"} type="file" accept={provider === "classifier" ? ".pt,.pth" : ".pt,.onnx,.engine"} onChange={(event) => void uploadModel(event.currentTarget.files?.[0])} hidden />
        <label className="field-label">{provider === "classifier" ? "本機 PyTorch 分類模型" : "本機 YOLO 模型"}<input aria-label="模型檔案路徑" value={modelName || modelPath} onChange={(event) => {
          setModelPath(event.target.value); setModelName(""); clearPreview(true);
        }} placeholder={provider === "classifier" ? "選擇或輸入本機 .pt 或 .pth 檔案" : "選擇或輸入本機 .pt 模型"} /></label>
        <p className="model-help">{provider === "classifier" ? "使用可信的 TorchScript 或 torchvision ResNet50 模型檔（.pt、.pth）。匯入上限 256 MiB。" : classifies ? "整張分類 YOLO 模型：.pt、.onnx、.engine，匯入上限 256 MiB。" : ".pt、.onnx、.engine · 256 MiB 上限"}</p>
      </> : <>
        <div className="model-actions">
          {supportsNativeFolderPicker() && <button className="quiet-button" type="button" onClick={() => void pickModel()}>使用原始位置…</button>}
          <a className="quiet-button model-download" href={classifies ? CLASSIFICATION_EXAMPLE_URL : EXAMPLE_URL} download={classifies ? "classification_adapter.py" : "annotation_adapter.py"}>下載 Python 範例</a>
        </div>
        <input ref={pythonInput} aria-label="匯入本機 Python 腳本" type="file" accept=".py,text/x-python" onChange={(event) => void uploadPython(event.currentTarget.files?.[0])} hidden />
        <label className="field-label">Python 腳本路徑<input value={scriptName || scriptPath} placeholder="或貼上 .py 檔案路徑" onChange={(event) => {
          setScriptPath(event.target.value); setScriptName(""); setTrusted(false); clearPreview(true);
        }} /></label>
        <p className="model-help">單檔可直接匯入。如果腳本需要旁邊的模型或模組，請使用原始路徑。</p>
        {classifies && <p className="model-help">腳本接收 <code>--image</code>，並輸出 <code>{'{"classification":{"label":"OK","score":0.91}}'}</code>。</p>}
        <details className="model-contract" open={environmentOpen} onToggle={(event) => setEnvironmentOpen(event.currentTarget.open)}><summary>Python 環境 · {pythonPath.trim() ? "自訂" : "自動選擇"}</summary>
          <label className="field-label">Python 執行檔路徑（選填）<input value={pythonPath} placeholder="例如：虛擬環境中的 python" onChange={(event) => changePythonEnvironment(event.target.value)} /></label>
          {supportsNativeFolderPicker() && <button className="quiet-button" type="button" onClick={() => void choosePythonEnvironment()}>選擇 Python 執行檔…</button>}
          {pythonPath && <button className="text-action" type="button" onClick={() => changePythonEnvironment("")}>使用自動選擇</button>}
          <p>先用自動選擇。模型需要額外套件時，再選擇已安裝套件的環境。</p>
        </details>
        <label className="checkbox-row model-check"><input type="checkbox" checked={trusted} onChange={(event) => setTrusted(event.target.checked)} /><span>我信任這個本機腳本並允許執行</span></label>
      </>}
      <div className="model-inference-fields">
        <label className="field-label">推論範圍<select aria-label="推論範圍" value={scope} onChange={(event) => { setScope(event.target.value as typeof scope); setBatchPage(0); clearPreview(); }}>
          <option value="single">目前影像</option><option value="filtered">篩選清單（{items.length} 張）</option>
          {queuePageIds.length > 0 && <option value="page">已選清單頁面（{queuePageIds.length} 張）</option>}
        </select></label>
        {scope === "filtered" && batchCount > 1 && <label className="field-label model-batch-field">選擇批次<select aria-label="選擇批次" value={page} onChange={(event) => { setBatchPage(Number(event.target.value)); clearPreview(); }}>
          {Array.from({ length: batchCount }, (_unused, index) => <option key={index} value={index}>{index * MODEL_BATCH_SIZE + 1}–{Math.min((index + 1) * MODEL_BATCH_SIZE, items.length)} 張</option>)}
        </select></label>}
      </div>
      <details className="model-contract model-advanced"><summary>推論選項<span className="model-option-value">信心度 {confidence.toFixed(2)}</span></summary>
        <label className="field-label range-label">最低信心度 <strong>{confidence.toFixed(2)}</strong><input type="range" min="0" max="1" step="0.01" value={confidence} onChange={(event) => {
          setConfidence(Number(event.target.value)); clearPreview();
        }} /></label>
        {classifies ? <label className="checkbox-row model-check"><input type="checkbox" checked={existingPolicy === "replace"} onChange={(event) => {
          setExistingPolicy(event.target.checked ? "replace" : "skip");
          setIncludeApproved(false);
          clearPreview();
        }} /><span>允許更換已有的影像分類</span></label> : <label className="field-label">處理既有物件標注<select value={existingPolicy} onChange={(event) => {
          setExistingPolicy(event.target.value as ModelPreviewRequest["existing"]);
          setIncludeApproved(false);
          clearPreview();
        }}><option value="skip">略過已有標注的影像</option><option value="append">保留並追加建議</option><option value="replace">覆蓋既有物件標注</option></select></label>}
        {existingPolicy === "replace" && <label className="checkbox-row model-check">
          <input type="checkbox" checked={includeApproved} onChange={(event) => {
            setIncludeApproved(event.target.checked);
            clearPreview();
          }} /><span>也覆蓋已核准的影像</span>
        </label>}
        <p>{classifies ? includeApproved ? "保留既有框選與分割。會備份已核准影像的原標注及審核紀錄，並重新列為待審查。"
          : "保留既有框選與分割。預設略過已有影像分類及已核准的影像。" : existingPolicy === "replace"
          ? "套用前會確認並備份原標注。沒有預測時會清除既有物件標注。納入的已核准影像會重新列為待審查。"
          : "已核准或已確認為負樣本的影像會略過。"}</p>
      </details>
      <div className="model-commands">
        <button ref={previewButton} className="primary-button model-run" type="button" disabled={Boolean(previewBlocker)} aria-describedby={previewBlocker ? "model-run-cue" : undefined} onClick={() => void runPreview(previewIds)}>
          {scope === "single" ? "試跑並預覽此圖" : scope === "page" ? `預覽所選頁面 ${previewIds.length} 張` : `預覽這批 ${previewIds.length} 張`}
        </button>
        <button className="secondary-button model-run" type="button" disabled={!canRun || dirty || !datasetItems.length} onClick={() => void runDataset()}>
          對整個資料集預標注（{datasetItems.length} 張）
        </button>
        {previewBlocker && <p id="model-run-cue" className="model-run-cue">{previewBlocker}</p>}
        {source && <button className="text-action model-check-button" type="button" onClick={() => void checkSetup()}>檢查模型設定</button>}
      </div>
    </fieldset>
    {(progress || notice) && <p className="model-status" role="status">{progress || notice}</p>}
    {error && <p className="model-error" role="alert">{error}</p>}
    {datasetRun && <section className="model-preview" aria-labelledby="dataset-run-title">
      <h3 id="dataset-run-title">整個資料集預標注</h3>
      <progress aria-label="整個資料集預標注進度" max={datasetRun.total} value={datasetRun.processed} />
      <p className="model-help" role="status">{DATASET_RUN_STATUS[datasetRun.status]} · {datasetRun.processed} / {datasetRun.total} 張。已套用 {datasetRun.applied} 張，略過 {datasetRun.skipped} 張，未對應 {datasetRun.unmapped} 張，失敗 {datasetRun.errors} 張。</p>
      {datasetRun.examples.length > 0 && <ul className="model-rows" aria-label="未處理影像範例">{datasetRun.examples.map((example, index) => <li key={index}>{example}</li>)}</ul>}
      {(datasetRun.status === "running" || datasetRun.status === "stopping") && <button className="quiet-button" type="button" disabled={datasetRun.status === "stopping"} onClick={stopDatasetRun}>停止處理</button>}
    </section>}
    {preview && <div className="model-preview">
      <div className="model-preview-heading"><h3 ref={previewHeading} tabIndex={-1}>{preview.demo ? "預標注操作範例" : "推論預覽"}</h3><button className="text-action" type="button" disabled={busy} onClick={closePreview}>關閉</button></div>
      {preview.demo ? <>
        <p className="model-help">這張圖上的紫色虛線是示範框。選擇自己的模型後，試跑結果會出現在同一位置，並可對應標籤後套用。</p>
        <button className="primary-button model-run" type="button" onClick={closePreview}>設定自己的模型</button>
      </> : <div className="model-preview-meta">
        {preview.model_name !== sourceName && <span className="model-preview-source" title={preview.model_name}>{preview.model_name}</span>}
        <span className="model-preview-count">{preview.items.length} 張影像</span>
      </div>}
      {!preview.demo && !result && <div className="model-preview-filters" aria-label={preview.items.length > 1 ? "預覽結果篩選" : "預覽結果"} role="group">
        {preview.items.length > 1 && <button type="button" className="quiet-button" aria-pressed={previewFilter === "all"} onClick={() => setPreviewFilter("all")}>全部 {preview.items.length}</button>}
        {(Object.keys(STATUS) as PreviewStatus[]).filter((status) => previewCounts[status] > 0).map((status) => preview.items.length > 1
          ? <button type="button" className="quiet-button" key={status} data-result={status} aria-pressed={previewFilter === status} onClick={() => setPreviewFilter(status)}>{STATUS[status]} {previewCounts[status]}</button>
          : <span key={status} data-result={status}>{STATUS[status]} {previewCounts[status]}</span>)}
      </div>}
      {!preview.demo && preview.labels.length > 0 && !result && <details className="model-mapping" open={showMapping} onToggle={(event) => setShowMapping(event.currentTarget.open)}>
        <summary>模型標籤對應<span>{unresolved.size ? `${unresolved.size} 個待對應` : `${preview.labels.length} 個類別`}</span></summary>
        {preview.labels.map((label) => <label className="field-label" key={label}>
          <span>{label} → {classificationPreview ? "整張影像分類" : "專案標籤"}</span>
          <select value={mapping.get(label) === null ? "ignore" : !mapping.has(label) ? "choose" : `label:${mapping.get(label)}`} disabled={busy} onChange={(event) => {
            const target = event.target.value;
            setMapping((prior) => {
              const next = new Map(prior);
              if (target === "choose") next.delete(label);
              else next.set(label, target === "ignore" ? null : target.slice(6));
              return next;
            });
          }}>
            <option value="choose">請選擇標籤</option>
            {(targetLabels.length ? targetLabels : preview.labels).map((target) => <option key={target} value={`label:${target}`}>{target}</option>)}
            <option value="ignore">略過此類別</option>
          </select>
        </label>)}
      </details>}
      {!preview.demo && !result && readyIds.length > 1 && <div className="model-batch-selection">
        <span>已勾選 {checkedIds.length} / {readyIds.length} 張</span>
        <button className="text-action" type="button" disabled={busy || readOnly} onClick={() => setCheckedIds(checkedIds.length === readyIds.length ? [] : readyIds)}>
          {checkedIds.length === readyIds.length ? "清除勾選" : "勾選本批可套用"}
        </button>
      </div>}
      {!preview.demo && !result && <ul className="model-rows" aria-label="預覽影像">
        {filteredPreviewItems?.map((item) => <li key={item.item_id} data-current={selectedId === item.item_id}>
          <div className="model-row">
            {item.status === "ready" && <input type="checkbox" aria-label={`套用 ${item.name}`} disabled={busy} checked={checkedIds.includes(item.item_id)} onChange={(event) => {
              const checked = event.target.checked;
              setCheckedIds((prior) => checked ? [...prior, item.item_id] : prior.filter((id) => id !== item.item_id));
            }} />}
            <button className="text-action" type="button" disabled={busy} aria-current={selectedId === item.item_id ? "true" : undefined} onClick={() => onSelectItem(item.item_id)}>{item.name}</button>
            <span data-result={item.status}>{item.classification ? `${item.classification.label} · ${Math.round(item.classification.score * 100)}%`
              : item.status === "ready" ? `${item.predictions.length} 個建議` : STATUS[item.status]}</span>
          </div>
          {item.classification && item.previous_classification && <p className="model-help">原有分類：{item.previous_classification}</p>}
          {item.overwrites_approved && <p className="model-help">已核准 · 套用後需重新審核</p>}
          {item.message && <p className={item.status === "error" ? "model-error" : "model-help"}>{item.message}</p>}
        </li>)}
      </ul>}
      {!preview.demo && !result && <>
        {applyBlocker && <p id="model-apply-cue" className="model-run-cue">{applyBlocker}</p>}
        <button className="primary-button model-run" type="button" disabled={busy || readOnly || Boolean(applyBlocker)} aria-describedby={applyBlocker ? "model-apply-cue" : undefined} onClick={() => void applyPreview()}>
          套用到 {applyRows.length} 張影像
        </button>
      </>}
      {result && <div role="status" className="model-status">已套用 {result.applied} 張（{result.detected} 個{classificationPreview ? "分類" : "建議"}），略過 {result.skipped} 張，失敗 {result.errors} 張。
        {[...result.items.filter((item) => item.status !== "applied"), ...preview.items.filter((item) => item.status === "error")].map((item) => <div key={item.item_id}>{item.name} · {item.message || (item.status === "error" ? "失敗" : "已略過")}</div>)}
      </div>}
      {retryIds.length > 0 && <button className="secondary-button model-run" type="button" disabled={busy || readOnly || dirty || !canRun} onClick={() => void runPreview(retryIds)}>重試 {retryIds.length} 張失敗影像</button>}
    </div>}
  </section>;
}
