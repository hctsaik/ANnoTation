import { useEffect, useRef, useState } from "react";
import { api } from "./api";
import { isDesktopHost, pickModelFile, pickPythonInterpreter, pickPythonScript, supportsNativeFolderPicker } from "./host";
import { MODEL_BATCH_SIZE, proposedLabels, type ModelApplyResult, type ModelOverlay, type ModelPreview, type ModelSetup, type ModelTask } from "./modelPreview";
import { forgetModel, readRecentModels, recentModelKey, rememberModel } from "./recentModels";
import pythonExample from "./samples/annotation_adapter.py?raw";
import classificationExample from "./samples/classification_adapter.py?raw";
import type { Item } from "./types";

type Props = {
  manifestId: string;
  selectedId: string;
  items: Item[];
  labels: string[];
  classificationLabels: string[];
  busy: boolean;
  dirty: boolean;
  readOnly: boolean;
  setBusy: (value: boolean) => void;
  onApplied: () => Promise<void>;
  onSelectItem: (itemId: string) => void;
  onOverlayChange: (value: ModelOverlay | null) => void;
};

const STATUS = { ready: "可套用", empty: "無預測", skipped: "已略過", error: "失敗" };
const EXAMPLE_URL = `data:text/plain;charset=utf-8,${encodeURIComponent(pythonExample)}`;
const CLASSIFICATION_EXAMPLE_URL = `data:text/plain;charset=utf-8,${encodeURIComponent(classificationExample)}`;
const PROVIDER_NAMES = { yolo: "YOLO", classifier: "PyTorch", python: "Python" };

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : "本機推論服務發生錯誤。";
}

export function ModelPanel({ manifestId, selectedId, items, labels, classificationLabels, busy, dirty, readOnly, setBusy, onApplied, onSelectItem, onOverlayChange }: Props) {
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
  const [append, setAppend] = useState(false);
  const [scope, setScope] = useState<"single" | "filtered">("single");
  const [batchPage, setBatchPage] = useState(0);
  const [preview, setPreview] = useState<ModelPreview | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  const [mapping, setMapping] = useState(() => new Map<string, string | null>());
  const [checkedIds, setCheckedIds] = useState<string[]>([]);
  const [result, setResult] = useState<ModelApplyResult | null>(null);
  const [progress, setProgress] = useState("");
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const operation = useRef(false);
  const modelInput = useRef<HTMLInputElement>(null);
  const pythonInput = useRef<HTMLInputElement>(null);
  const previewHeading = useRef<HTMLHeadingElement>(null);
  const previewButton = useRef<HTMLButtonElement>(null);
  const providerInput = useRef<HTMLSelectElement>(null);

  const batchCount = Math.max(1, Math.ceil(items.length / MODEL_BATCH_SIZE));
  const page = Math.min(batchPage, batchCount - 1);
  const batchItems = items.slice(page * MODEL_BATCH_SIZE, (page + 1) * MODEL_BATCH_SIZE);
  const previewIds = scope === "single" ? (selectedId ? [selectedId] : []) : batchItems.map((item) => item.item_id);
  const selectedRows = preview?.items.filter((item) => checkedIds.includes(item.item_id)) ?? [];
  const unresolved = new Set(selectedRows.flatMap(proposedLabels).filter((label) => !mapping.has(label)));
  const applyRows = selectedRows.filter((item) => proposedLabels(item).some((label) => typeof mapping.get(label) === "string"));
  const activeRow = preview?.items.find((item) => item.item_id === selectedId && item.status === "ready");
  const retryIds = [...(preview?.items ?? []), ...(result?.items ?? [])]
    .filter((item) => item.status === "error").map((item) => item.item_id);
  const isPython = provider === "python";
  const classifies = task === "classification";
  const classificationPreview = (preview?.task ?? task) === "classification" && !preview?.demo;
  const targetLabels = classificationPreview ? classificationLabels : labels;
  const source = (isPython ? scriptPath : modelPath).trim();
  const configuredName = isPython ? scriptName : modelName;
  const profile = { provider, task, source, name: configuredName, pythonPath: isPython ? pythonPath.trim() : "", confidence };
  const currentProfileKey = recentModelKey(profile);
  const recentKey = recentModels.some((entry) => recentModelKey(entry) === currentProfileKey) ? currentProfileKey : "";
  const setup: ModelSetup = isPython
    ? { provider, task, script_path: source, model_name: scriptName || undefined, python_path: profile.pythonPath }
    : { provider, task, model_path: source, model_name: modelName || undefined };
  const canRun = Boolean(source && (!isPython || trusted));

  useEffect(() => {
    const target = previewHeading.current;
    if (!target) return;
    target.focus();
  }, [preview?.preview_id]);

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
      const selected = await (isPython ? pickPythonScript(scriptPath) : pickModelFile(modelPath, provider === "classifier"));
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

  function changePythonEnvironment(path: string) {
    setPythonPath(path);
    setTrusted(false);
    clearPreview(true);
  }

  async function choosePythonEnvironment() {
    try {
      const path = await pickPythonInterpreter(pythonPath || undefined);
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
    setScope("single");
    setAppend(false);
    setTrusted(false);
    setNotice(`已載入 ${selected.name} 的設定。`);
  }

  async function checkSetup() {
    setNotice("");
    await perform("正在檢查模型設定…", async () => {
      const check = await api.checkModelSetup(setup);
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
      const value = await api.previewModel(manifestId, {
        ...setup,
        ...(isPython ? { trust_local_script: trusted } : {}),
        confidence,
        item_ids: itemIds,
        existing: append ? (classifies ? "replace" : "append") : "skip",
      });
      if (value.items.some((item) => item.status === "ready" || item.status === "empty")) {
        setRecentModels(rememberModel({ ...profile, name: value.model_name }));
      }
      setMapping((prior) => {
        const next = new Map(prior);
        const configuredLabels = (value.task ?? task) === "classification" ? classificationLabels : labels;
        for (const label of value.labels) {
          const previous = prior.get(label);
          if (previous === null || (previous && (!configuredLabels.length || configuredLabels.includes(previous)))) continue;
          if (!configuredLabels.length || configuredLabels.includes(label)) next.set(label, label);
          else next.delete(label);
        }
        return next;
      });
      setCheckedIds(value.items.filter((item) => item.status === "ready").map((item) => item.item_id));
      setShowSettings(false);
      setPreview(value);
    });
  }

  async function applyPreview() {
    if (!preview || preview.demo || result || dirty || unresolved.size || !applyRows.length) return;
    await perform("套用模型建議…", async () => {
      const value = await api.applyModel(manifestId, {
        preview_id: preview.preview_id,
        item_ids: applyRows.map((item) => item.item_id),
        label_map: Object.fromEntries(preview.labels.filter((label) => mapping.has(label)).map((label) => [label, mapping.get(label) ?? null])),
      });
      setResult(value);
      if (value.applied > 0) await onApplied();
    });
  }

  return <section className="card inspector-card model-panel" aria-labelledby="model-panel-title" aria-busy={Boolean(progress)}>
    <div className="inspector-title"><span className="inspector-icon violet" aria-hidden="true">✦</span><div><h2 id="model-panel-title">AI 預標注</h2><p>預覽本機模型的建議，再選擇套用。</p></div></div>
    {preview && !preview.demo && <button className="quiet-button model-settings-toggle" type="button" disabled={busy} aria-expanded={showSettings} aria-controls="model-fields" onClick={() => setShowSettings((current) => !current)}>
      {showSettings ? "收合推論設定" : "調整推論設定"}
    </button>}
    <fieldset id="model-fields" className="model-fields" hidden={Boolean(preview) && !showSettings} disabled={busy || readOnly}>
      <legend className="visually-hidden">本機模型設定</legend>
      {!source && !classifies && <div className="model-demo-start">
        <p>第一次使用？先在目前影像試看範例。</p>
        <button className="secondary-button" type="button" disabled={!selectedId || dirty} onClick={() => void showDemo()}>試看一張範例</button>
      </div>}
      {recentModels.length > 0 && <div className="model-recent">
        <label className="field-label">最近使用的模型<select aria-label="最近使用的模型" value={recentKey} onChange={(event) => openRecentModel(event.target.value)}>
          <option value="">選擇先前試跑的模型</option>
          {recentModels.map((entry) => <option key={recentModelKey(entry)} value={recentModelKey(entry)}>
            {entry.name} · {PROVIDER_NAMES[entry.provider]}{entry.task === "classification" ? " · 整張分類" : ""}{entry.pythonPath ? ` · ${entry.pythonPath.replace(/\\/g, "/").split("/").slice(-3, -2).join("") || "自訂環境"}` : ""}
          </option>)}
        </select></label>
        {recentKey && <button className="text-action" type="button" onClick={() => setRecentModels(forgetModel(recentKey))}>從最近使用移除</button>}
      </div>}
      <label className="field-label">模型來源<select ref={providerInput} aria-label="模型來源" value={provider} onChange={(event) => {
        const next = event.target.value as ModelSetup["provider"];
        if (provider !== "python" && next !== "python") {
          setModelPath("");
          setModelName("");
        }
        setProvider(next);
        if (next === "classifier") setTask("classification");
        setAppend(false);
        setTrusted(false);
        clearPreview(true);
      }}><option value="yolo">Ultralytics YOLO</option><option value="classifier">PyTorch 分類器</option><option value="python">自訂 Python</option></select></label>
      {provider !== "classifier" && <label className="field-label">推論類型<select aria-label="推論類型" value={task} onChange={(event) => {
        setTask(event.target.value as ModelTask);
        setAppend(false);
        clearPreview(true);
      }}><option value="detection">框選與分割</option><option value="classification">整張圖片分類</option></select></label>}
      {!isPython ? <>
        <div className="model-actions">
          {(provider === "classifier" ? supportsNativeFolderPicker() : isDesktopHost()) && <button className="secondary-button" type="button" onClick={() => void pickModel()}>選擇模型檔案…</button>}
          <button className="secondary-button" type="button" onClick={() => modelInput.current?.click()}>匯入本機模型檔…</button>
        </div>
        <input ref={modelInput} aria-label={provider === "classifier" ? "匯入本機 PyTorch 分類模型" : "匯入本機 YOLO 模型"} type="file" accept={provider === "classifier" ? ".pt,.pth" : ".pt,.onnx,.engine"} onChange={(event) => void uploadModel(event.currentTarget.files?.[0])} hidden />
        <label className="field-label">{provider === "classifier" ? "本機 PyTorch 分類模型" : "本機 YOLO 模型"}<input aria-label="模型檔案路徑" value={modelName || modelPath} onChange={(event) => {
          setModelPath(event.target.value); setModelName(""); clearPreview(true);
        }} placeholder={provider === "classifier" ? "選擇或輸入本機 .pt 或 .pth 檔案" : "選擇或輸入本機 .pt 模型"} /></label>
        <p className="model-help">{provider === "classifier" ? "使用可信的 TorchScript 或 torchvision ResNet50 權重（.pt、.pth）。匯入上限 256 MiB。" : classifies ? "請選擇整張分類的 YOLO 模型。支援 .pt、.onnx、.engine。匯入上限 256 MiB。" : "支援 .pt、.onnx、.engine。匯入上限 256 MiB。"}</p>
      </> : <>
        <div className="model-actions">
          <button className="secondary-button" type="button" onClick={() => pythonInput.current?.click()}>匯入 Python 檔案…</button>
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
      <label className="field-label">推論範圍<select aria-label="推論範圍" value={scope} onChange={(event) => { setScope(event.target.value as typeof scope); setBatchPage(0); }}>
        <option value="single">目前影像</option><option value="filtered">篩選清單（{items.length} 張）</option>
      </select></label>
      {scope === "filtered" && batchCount > 1 && <label className="field-label">選擇批次<select aria-label="選擇批次" value={page} onChange={(event) => setBatchPage(Number(event.target.value))}>
        {Array.from({ length: batchCount }, (_unused, index) => <option key={index} value={index}>{index * MODEL_BATCH_SIZE + 1}–{Math.min((index + 1) * MODEL_BATCH_SIZE, items.length)} 張</option>)}
      </select></label>}
      <details className="model-contract model-advanced"><summary>推論選項</summary>
        <label className="field-label range-label">最低信心度 <strong>{confidence.toFixed(2)}</strong><input type="range" min="0" max="1" step="0.01" value={confidence} onChange={(event) => {
          setConfidence(Number(event.target.value)); clearPreview();
        }} /></label>
        <label className="checkbox-row model-check"><input type="checkbox" checked={append} onChange={(event) => { setAppend(event.target.checked); clearPreview(); }} /><span>{classifies ? "允許更換已有的影像分類" : "在已有標注的影像中新增建議"}</span></label>
        <p>{classifies ? "保留既有框選與分割。預設略過已有影像分類及已核准的影像。" : "預設略過已有標注的影像。已核准或已確認為負樣本的影像會略過。"}</p>
      </details>
      <button ref={previewButton} className="primary-button model-run" type="button" disabled={!canRun || !previewIds.length || dirty} onClick={() => void runPreview(previewIds)}>
        {scope === "single" ? "試跑並預覽此圖" : `預覽這批 ${previewIds.length} 張`}
      </button>
      <button className="quiet-button model-check-button" type="button" disabled={!source} onClick={() => void checkSetup()}>檢查模型設定</button>
      {dirty && <p className="model-help">先保存目前標注，即可執行或套用預測。</p>}
    </fieldset>
    {(progress || notice) && <p className="model-status" role="status">{progress || notice}</p>}
    {error && <p className="model-error" role="alert">{error}</p>}
    {preview && <div className="model-preview">
      <div className="model-preview-heading"><h3 ref={previewHeading} tabIndex={-1}>{preview.demo ? "預標注操作範例" : "推論預覽"}</h3><button className="text-action" type="button" disabled={busy} onClick={closePreview}>關閉</button></div>
      {preview.demo ? <>
        <p className="model-help">這張圖上的紫色虛線是示範框。選擇自己的模型後，試跑結果會出現在同一位置，並可對應標籤後套用。</p>
        <button className="primary-button model-run" type="button" onClick={closePreview}>設定自己的模型</button>
      </> : <p className="model-help">{preview.model_name} · {preview.items.length} 張。{result ? "已處理本次預覽。" : classificationPreview ? "每張顯示建議的影像分類、信心度和原有分類。" : "畫布用紫色虛線顯示建議。"}</p>}
      {!preview.demo && preview.labels.length > 0 && !result && <div className="model-mapping" aria-label="模型標籤對應">
        <h4>模型標籤對應</h4>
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
      </div>}
      {!preview.demo && !result && <ul className="model-rows" aria-label="預覽影像">
        {preview.items.map((item) => <li key={item.item_id}>
          <div className="model-row">
            {item.status === "ready" && <input type="checkbox" aria-label={`套用 ${item.name}`} disabled={busy} checked={checkedIds.includes(item.item_id)} onChange={(event) => {
              const checked = event.target.checked;
              setCheckedIds((prior) => checked ? [...prior, item.item_id] : prior.filter((id) => id !== item.item_id));
            }} />}
            <button className="text-action" type="button" disabled={busy} aria-current={selectedId === item.item_id ? "true" : undefined} onClick={() => onSelectItem(item.item_id)}>{item.name}</button>
            <span>{item.classification ? `${item.classification.label} · ${Math.round(item.classification.score * 100)}%`
              : item.status === "ready" ? `${item.predictions.length} 個建議` : STATUS[item.status]}</span>
          </div>
          {item.classification && item.previous_classification && <p className="model-help">原有分類：{item.previous_classification}</p>}
          {item.message && <p className={item.status === "error" ? "model-error" : "model-help"}>{item.message}</p>}
        </li>)}
      </ul>}
      {!preview.demo && !result && <>
        {unresolved.size > 0 && <p className="model-help">請對應或略過 {unresolved.size} 個未對應類別。</p>}
        <button className="primary-button model-run" type="button" disabled={busy || readOnly || dirty || unresolved.size > 0 || !applyRows.length} onClick={() => void applyPreview()}>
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
