import { ScoreReview } from "./ScoreReview";
import { ModelPrefetch, prefetchWindow } from "./modelPrefetch";
import { defaults, ExtensionParameters, type Parameters } from "./ExtensionParameters";
import type { Region } from "./StudioControls";
import { useEffect, useLayoutEffect, useRef, useState, type DragEvent } from "react";
import { api, recipePermits, type SavedRecipe } from "./api";
import { isNativeAppHost, pickModelFile, pickPythonInterpreter, pickPythonScript, supportsNativeFolderPicker } from "./host";
import { candidateRequest, decideCandidates, suggestions, type Decision, type Decisions, type PredictionSummary, type PredictionRun, MODEL_BATCH_SIZE, mergeModelLabelMapping, modelApplyRequest, modelRowCanApply, proposedLabels, type ModelApplyResult, type ModelOverlay, type ModelPreview, type ModelPreviewRequest, type ModelSetup, type ModelTask, type PreviewItem, type QueueModelPreviewRequest } from "./modelPreview";
import { forgetModel, readModelOptions, readRecentModels, recentModelKey, rememberModel, rememberModelOptions } from "./recentModels";
import pythonExample from "./samples/annotation_adapter.py?raw";
import classificationExample from "./samples/classification_adapter.py?raw";
import type { Item } from "./types";
import "./model-inspector.css";

type Props = {
  fast?:boolean;
  paused?:boolean;
  pipeline?:{current:import("./labelPipeline").Setup|undefined};
  documentVersion?:string;
  recipes?:SavedRecipe[];
  onRecipes?:(value:SavedRecipe[])=>void;
  access?:import("./ExtensionPanel").ExtensionAccessList;
  region?: Region | null;
  lockedLabels?: ReadonlySet<string>;
  manifestId: string;
  selectedId: string;
  items: Item[];
  datasetItems: readonly Pick<Item, "item_id" | "shape_count">[];
  labels: string[];
  classificationLabels: string[];
  busy: boolean;
  dirty: boolean;
  readOnly: boolean;
  setBusy: (value: boolean) => void;
  openExtensions?: () => void;
  reviewRange?: [number, number];
  queuePreviewRequest: QueueModelPreviewRequest | null;
  onQueuePreviewHandled: () => void;
  onApplied: () => Promise<void>;
  onSelectItem: (itemId: string) => void;
  onOverlayChange: (value: ModelOverlay | null) => void;
};

const STATUS = { ready: "可套用", empty: "無預測", skipped: "已略過", error: "失敗" };
const EXAMPLE_URL = `data:text/plain;charset=utf-8,${encodeURIComponent(pythonExample)}`;
const CLASSIFICATION_EXAMPLE_URL = `data:text/plain;charset=utf-8,${encodeURIComponent(classificationExample)}`;
const PROVIDER_NAMES = { yolo: "YOLO", classifier: "PyTorch", python: "Python", extension:"預測外掛" };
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

export function ModelPanel({ fast, paused, pipeline, openExtensions, reviewRange = [40,60], documentVersion, recipes=[], onRecipes, access, region, lockedLabels, manifestId, selectedId, items, datasetItems, labels, classificationLabels, busy, dirty, readOnly, setBusy, queuePreviewRequest, onQueuePreviewHandled, onApplied, onSelectItem, onOverlayChange }: Props) {
  const [auto,setAuto]=useState(false);
  const [autoStatus,setAutoStatus]=useState("");
  const [retryAuto,setRetryAuto]=useState(0);
  const [prefetch]=useState(()=>new ModelPrefetch<ModelPreview>());
  const order=useRef({key:"",generation:0});
  const [initialOptions] = useState(readModelOptions);
  const [provider, setProvider] = useState<ModelSetup["provider"]>(initialOptions.provider);
  const [task, setTask] = useState<ModelTask>(initialOptions.task);
  const [modelPath, setModelPath] = useState("");
  const [modelName, setModelName] = useState("");
  const [scriptPath, setScriptPath] = useState("");
  const [scriptName, setScriptName] = useState("");
  const [pythonPath, setPythonPath] = useState("");
  const [recentModels, setRecentModels] = useState(readRecentModels);
  const [environmentOpen, setEnvironmentOpen] = useState(false);
  const [trusted, setTrusted] = useState(false);
  const [iou,setIou]=useState<number|null>(initialOptions.iou);
  const nms=provider==="yolo" && task==="detection";
  const [confidence, setConfidence] = useState(initialOptions.confidence);
  const [floor, setFloor] = useState<number | null>(initialOptions.floor);
  useEffect(() => {
    rememberModelOptions({ provider, task, confidence, floor, iou });
  }, [provider, task, confidence, floor, iou]);
  const [historyOpen, setHistoryOpen] = useState(false);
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
  const [decisions,setDecisions]=useState<Decisions>({});
  const [focused,setFocused]=useState("");
  const [whole,setWhole]=useState(false);
  const individual=!!preview?.run_id && !whole;
  const request=individual ? candidateRequest(preview!,decisions,mapping) : null;
  const [kept, setKept] = useState<Record<string, number[]>>({});
  const [previewRegion, setPreviewRegion] = useState<Region | null>(null);
  const selectedRows = individual ? preview!.items.filter(r=>request?.item_ids.includes(r.item_id)).map(r=>({
    ...r,predictions:r.predictions.filter(c=>request!.selected_candidate_ids![r.item_id].includes(String(c.candidate_id)))
  })) : preview?.items.filter(item => checkedIds.includes(item.item_id)).flatMap(item => {
    const indices = kept[item.item_id];
    if (!indices) return [item];
    return indices.length ? [{ ...item, predictions: item.predictions.filter((_, i) => indices.includes(i)) }] : [];
  }) ?? [];
  const unresolved = new Set((individual ? preview!.items : selectedRows).flatMap(proposedLabels).filter((label) => !mapping.has(label)));
  const replacingObjects = preview?.existing === "replace" && preview.task === "detection";
  const applyRows = preview ? selectedRows.filter((item) => modelRowCanApply(preview, item, mapping)) : [];
  const heatmap=preview?.items.find(row=>row.item_id===selectedId && row.heatmap) ? preview.preview_id : undefined;
  const activeRow = preview?.items.find((item) => item.item_id === selectedId && item.status === "ready");
  const candidateIndices = activeRow && (kept[activeRow.item_id] ?? activeRow.predictions.map((_, i) => i));
  const candidateSet = new Set(candidateIndices);
  const retryIds = [...(preview?.items ?? []), ...(result?.items ?? [])]
    .filter((item) => item.status === "error").map((item) => item.item_id);
  const [extensionId,setExtensionId]=useState("");
  const [params,setParams]=useState<Parameters|null>({});
  const isExtension=provider==="extension";
  const grant=isExtension ? access?.[extensionId] : undefined;
  const plugin=grant?.entry;
  useEffect(()=>{
    if (isExtension && extensionId && !plugin) {
      setExtensionId("");
      clearPreview(true);
    }
  },[plugin,isExtension,extensionId]);
  const isPython = provider === "python";
  const classifies = task === "classification";
  const classificationPreview = (preview?.task ?? task) === "classification" && !preview?.demo;
  const targetLabels = classificationPreview ? classificationLabels : labels;
  const source = isExtension ? plugin?.digest ?? "" : (isPython ? scriptPath : modelPath).trim();
  const configuredName = isExtension ? plugin?.manifest.name ?? "" : isPython ? scriptName : modelName;
  const sourceName = configuredName || source.split(/[\\/]/).at(-1) || source;
  const profile = { provider, task, source, name: configuredName, pythonPath: isPython ? pythonPath.trim() : "", confidence };
  const currentProfileKey = recentModelKey(profile);
  const recentKey = recentModels.some((entry) => recentModelKey(entry) === currentProfileKey) ? currentProfileKey : "";
  const sourceVerification = verification?.key === currentProfileKey ? verification.level : undefined;
  const sourceState = isPython && !trusted ? "untrusted" : sourceVerification ? "verified" : "selected";
  const setup: ModelSetup = isExtension
    ? { provider,task,extension_id:plugin?.extension_id,digest:plugin?.digest,permit_id:grant?.permit_id,params:params ?? {} }
    : isPython
    ? { provider, task, script_path: source, model_name: scriptName || undefined, python_path: profile.pythonPath }
    : { provider, task, model_path: source, model_name: modelName || undefined };
  const [input,setInput]=useState<SavedRecipe>();
  const pinned=input && {recipe_id:input.recipe_id,version:input.version,recipe_digest:input.recipe_digest};
  const permits=input && recipePermits(input.recipe,access);
  const stale=!!input && !recipes.some(r=>r.recipe_id===input.recipe_id && r.version===input.version && r.recipe_digest===input.recipe_digest);
  function verifyInput(value:ModelPreview) {
    if ((value.recipe_digest ?? null)!==(pinned?.recipe_digest ?? null))
      throw new Error("回傳配方與推論輸入不符，請重新選擇配方。");
  }
  const geometry = input?.recipe.steps.filter(s => s.enabled && ["crop", "resize", "pad"].includes(s.op)) ?? [];
  const cropped = geometry.some(s => s.op === "crop");
  const unsafeReplace = cropped && !classifies && existingPolicy === "replace";
  const canRun = Boolean(!unsafeReplace && !stale && source && (!isPython || trusted) && (!isExtension || (grant && params)));
  const predictionOptions = {
    ...(pinned ? {inference_recipe:pinned} : {}),
    ...(permits && Object.keys(permits).length ? {permits} : {}),
    ...setup,
    ...(isPython ? { trust_local_script: trusted } : {}),
    confidence,
    ...(nms && iou!==null ? {iou} : {}),
    ...(floor != null ? {candidate_floor:floor} : {}),
    existing: existingPolicy,
    ...(includeApproved && existingPolicy === "replace" ? { include_approved: true } : {}),
  };
  useLayoutEffect(()=>{
    if(!pipeline)return;
    pipeline.current=canRun && task==="detection" && !region ? predictionOptions : undefined;
    return ()=>{pipeline.current=undefined;};
  });
  const autoModel=JSON.stringify([provider,source,task,profile.pythonPath,grant?.permit_id]);
  const previousModel=useRef(autoModel);
  const lastFast=useRef(false);
  useEffect(()=>{
    if(fast && !lastFast.current && canRun && task==="detection" && !region && existingPolicy!=="replace" && !preview){
      setAuto(true);
    }else if(!fast && lastFast.current)stopAuto();
    lastFast.current=!!fast&&(lastFast.current||canRun);
  },[fast,canRun,region,task,existingPolicy,preview]);
  const autoOptions=JSON.stringify(predictionOptions);
  const orderedIds=JSON.stringify(items.map(item=>item.item_id));
  const position=items.findIndex(item=>item.item_id===selectedId);
  const autoBlocked=!canRun || readOnly || existingPolicy==="replace" || !!region;
  useLayoutEffect(()=>{
    const changed=previousModel.current!==autoModel;
    previousModel.current=autoModel;
    if (paused) {prefetch.stop();return;}
    if (!auto || autoBlocked || changed) {
      prefetch.stop();
      if(auto) setAuto(false);
      return;
    }
    if (order.current.key!==orderedIds) order.current={key:orderedIds,generation:order.current.generation+1};
    if (!selectedId || position<0 || busy || dirty || items[position].review_status==="approved") {
      prefetch.pause();
      setAutoStatus(dirty ? "草稿尚未儲存，已暫停。" : "目前影像暫不預覽。");
      return;
    }
    const ids=items.slice(position).filter((item,index)=>!index || item.review_status!=="approved")
      .slice(0,fast?prefetchWindow(items.slice(position,position+6)):6).map(item=>item.item_id);
    const controller=new AbortController();
    const live=()=>!controller.signal.aborted;
    let expires:number|undefined;
    const fail=(error:unknown)=>{
      if(!live()) return;
      setAutoStatus("自動預覽失敗。"+errorMessage(error));
      onOverlayChange(null);
      if([403,409].includes((error as {status?:number})?.status ?? 0)) {
        prefetch.stop();setAuto(false);setError(errorMessage(error));
      }
    };
    setAutoStatus("正在預覽目前影像…");
    const start=Date.now();
    const timer=window.setTimeout(async()=>{
      try {
        const data=await api.prefetchContext(manifestId,{...predictionOptions,item_ids:ids},controller.signal);
        if (!live()) return;
        if(data.targets[0]?.item_id!==selectedId || data.targets[0].approved) {
          prefetch.stop();setAutoStatus("已核准或不可用，略過此圖。");return;
        }
        const expiry=data.ttl*1000-(Date.now()-start);
        if(expiry<=0) throw Object.assign(new Error("請重新授權後再預覽。"),{status:403});
        expires=window.setTimeout(()=>fail(Object.assign(new Error("預覽已過期，請重新啟用。"),{status:403})),Math.min(expiry,14*60000));
        prefetch.schedule({manifest:manifestId,model_digest:data.model_digest,options:autoOptions,
          recipe_digest:pinned?.recipe_digest ?? null,generation:order.current.generation,
          authorization:JSON.stringify([grant?.permit_id,permits,trusted])},data.targets,async target=>{
            const value=await api.previewModel(manifestId,{...predictionOptions,item_ids:[target.item_id],
              prefetch:{target,model_digest:data.model_digest}});
            verifyInput(value);
            const row=value.items[0];
            if(value.items.length!==1 || row.item_id!==target.item_id || row.status==="error")
              throw new Error(row?.message ?? "預覽項目不符。");
            return value;
          },{error:fail,cancel:e=>[403,409].includes((e as {status?:number})?.status ?? 0),show:value=>{
            if(!live()) return;
            const row=value.items[0];
            onOverlayChange({manifestId,itemId:selectedId,automatic:true,shapes:row.predictions,heatmap:row.heatmap ? value.preview_id : undefined});
            setAutoStatus(row.classification ? "唯讀預測 · "+row.classification.label :
              row.status==="skipped" ? row.message ?? "已略過" : "唯讀預覽 · "+row.predictions.length+" 個建議");
          }});
      } catch(error) {fail(error);}
    },150);
    return ()=>{
      controller.abort();window.clearTimeout(timer);window.clearTimeout(expires);
      prefetch.pause();onOverlayChange(null);
    };
  },[fast,paused,auto,autoBlocked,manifestId,selectedId,documentVersion,orderedIds,autoOptions,retryAuto,busy,dirty,onOverlayChange]);
  useEffect(()=>()=>prefetch.stop(),[prefetch]);
  function stopAuto() {
    setAuto(false);prefetch.stop();setAutoStatus("");
  }
  const previewBlocker = dirty ? "先保存目前標注，即可執行或套用預測。"
    : stale ? "配方已更新，請重新選擇推論輸入。"
    : unsafeReplace ? "裁切配方僅處理部分影像，請將既有物件設為追加或略過。"
    : isExtension && !plugin ? "請先到設定的 Python 擴充授權 predict 外掛，再選擇預測外掛。"
    : isExtension && !params ? "請檢查外掛參數。"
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
  const lockedPrediction = !classificationPreview && applyRows.some(row => row.predictions.some(shape => {
    const label = mapping.get(shape.label);
    return label != null && lockedLabels?.has(label);
  }));
  const applyBlocker = lockedPrediction ? "選取的預測包含已鎖定類別，請取消勾選或先解鎖。"
    : dirty ? "保存目前標注後即可套用。"
    : !readyIds.length ? "本批沒有可套用的建議。"
    : !request && unresolved.size ? `請對應或略過 ${unresolved.size} 個未對應類別。`
    : individual && !request ? "勾選要保留的候選，按套用才會寫入標注。"
    : !individual && !checkedIds.length ? "請勾選要套用的影像。"
    : !applyRows.length ? "已略過所選影像的所有預測類別。"
    : "";

  const activeDecisions=activeRow && decisions.rows?.[activeRow.item_id];
  const reviewQueue = individual && !result ? preview!.items.flatMap(row=>row.status!=="ready" ? [] :
    suggestions(row).map(c=>{
      const id=String(c.candidate_id);
      return {item:row.item_id, id, state:decisions.rows?.[row.item_id]?.[id] ?? "pending"};
    })) : [];
  const undecided=reviewQueue.filter(c=>c.state==="pending").length;
  const accepted=reviewQueue.filter(c=>c.state==="accept").length;
  const focusAfterSwitch=useRef("");
  function jumpCandidate({item,id}:{item:string;id:string}) {
    setPreviewFilter("all");
    setFocused(id);
    if (selectedId!==item) {
      focusAfterSwitch.current=id;
      onSelectItem(item);
    } else reviewRows.current.get(id)?.focus();
  }
  function nextUndecided() {
    const current=reviewQueue.findIndex(c=>c.id===focused && c.item===selectedId);
    const start=current<0 ? Math.max(0,reviewQueue.findIndex(c=>c.item===selectedId)) : current+1;
    const next=[...reviewQueue.slice(start),...reviewQueue.slice(0,start)].find(c=>c.state==="pending");
    if (next) jumpCandidate(next);
  }
  const reviewRows=useRef(new Map<string,HTMLInputElement>());
  useEffect(() => {
    if (!focused || !activeRow) return;
    const field=reviewRows.current.get(focused);
    if (field && focusAfterSwitch.current===focused) {
      field.focus({preventScroll:true});
      focusAfterSwitch.current="";
    }
    field?.scrollIntoView?.({ block: "nearest" });
  }, [activeRow, focused]);
  function decide(decision:Decision,id?:string) {
    if (!preview || busy || readOnly || dirty) return;
    const rows=id && activeRow ? [activeRow] : preview.items;
    setDecisions(prev=>rows.reduce((state,row)=>decideCandidates(state,preview,row,decision,id),prev));
  }
  const previousCount=applyRows.reduce((n,row)=>n+(datasetItems.find(i=>i.item_id===row.item_id)?.shape_count ?? 0),0);
  const proposalCount=applyRows.reduce((n,row)=>n+(row.classification ? 1 : row.predictions.filter(p=>mapping.get(p.label)).length),0);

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
    if(auto) return;
    if (!activeRow || result || classificationPreview) {
      onOverlayChange(heatmap && !result ? {manifestId,itemId:selectedId,shapes:[],heatmap} : null);
      return;
    }
    const accepted = kept[activeRow.item_id] && new Set(kept[activeRow.item_id]);
    const shapes = activeRow.predictions.flatMap((shape, index) => {
      if (individual ? activeDecisions?.[String(shape.candidate_id)]==="reject" : accepted && !accepted.has(index)) return [];
      if (preview?.demo) return [shape];
      const label = mapping.get(shape.label);
      return label === null ? [] : [{ ...shape, label: label ?? shape.label }];
    });
    const review=individual ? {active:focused, decisions:activeDecisions ?? {}, select:(id:string)=>{
      setFocused(id);
      reviewRows.current.get(id)?.focus({preventScroll:true});
      reviewRows.current.get(id)?.scrollIntoView?.({block:"nearest"});
    }} : undefined;
    onOverlayChange({ manifestId, itemId: activeRow.item_id, shapes, heatmap, demo: preview?.demo, review });
    return () => onOverlayChange(null);
  }, [auto, activeRow, selectedId, heatmap, individual, focused, activeDecisions, kept, classificationPreview, manifestId, mapping, onOverlayChange, preview?.demo, result]);

  useEffect(() => {
    if (previewRegion && region !== previewRegion && !result) clearPreview();
    if (region && region !== previewRegion) setShowSettings(true);
  }, [previewRegion, region, result]);

  function clearPreview(clearMapping = false) {
    setKept({});
    setDecisions({});
    setFocused("");
    setWhole(false);
    setPreviewRegion(null);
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
    if (isExtension) return;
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
    setFloor(selected.floor ?? null);
    setIou(selected.iou ?? null);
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

  async function runPreview(itemIds: string[], roi?: Region) {
    if (!canRun || dirty || !itemIds.length) return;
    stopAuto();
    clearPreview();
    await perform(`正在預覽 ${itemIds.length} 張影像…`, async () => {
      await prefetch.drain();
      const value = await api.previewModel(manifestId, { ...predictionOptions, item_ids: itemIds,
        ...(roi ? { roi, existing: "append", include_approved: false } : {}) });
      verifyInput(value);
      setPreviewRegion(roi ?? null);
      if (value.items.some((item) => item.status === "ready" || item.status === "empty")) {
        if (!isExtension) setRecentModels(rememberModel({ ...profile, name: value.model_name, ...(floor != null ? {floor} : {}), ...(nms && iou != null ? {iou} : {}) }));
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
    if (!preview || preview.demo || result || busy || dirty || readOnly || applyBlocker || (individual && !request)) return;
    const approvedCount = applyRows.filter((item) => item.overwrites_approved).length;
    const approvedWarning = approvedCount ? `其中 ${approvedCount} 張已核准，套用後會重新列為待審查。` : "";
    const requiresConfirmation = replacingObjects || approvedCount > 0;
    const operation = replacingObjects ? `並覆蓋 ${previousCount} 個既有圖形？${individual ? "" : "無預測時會清除框選。"}`
      : "並更換整張影像分類？原有圖形和其他標注資訊會保留。";
    if (requiresConfirmation && !window.confirm(`套用到 ${applyRows.length} 張影像${operation}原標注會保存在本機備份。${approvedWarning}`)) return;
    await perform("套用模型建議…", async () => {
      const partial = applyRows.filter(item => kept[item.item_id]);
      const value = await api.applyModel(manifestId, request ?? {
        ...modelApplyRequest(preview, applyRows, mapping),
        ...(partial.length ? { prediction_indices: Object.fromEntries(partial.map(item => [item.item_id, kept[item.item_id]])) } : {}),
      });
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
      await prefetch.drain();
      let continuation: string | undefined;
      let recordedModel = false;
      let awaitingApply = false;
      try {
        for (let offset = 0; offset < ids.length && !control.stopRequested; offset += MODEL_BATCH_SIZE) {
          const batchIds = ids.slice(offset, offset + MODEL_BATCH_SIZE);
          const batch = `${Math.floor(offset / MODEL_BATCH_SIZE) + 1} / ${Math.ceil(ids.length / MODEL_BATCH_SIZE)}`;
          setProgress(`正在預覽第 ${batch} 批影像…`);
          const value = await api.previewModel(manifestId, { ...predictionOptions, item_ids: batchIds,
            ...(continuation ? {continuation_id:continuation} : {}) });
          verifyInput(value);
          continuation = value.continuation_id;
          if (control.stopRequested) break;
          if (value.items.length !== batchIds.length || value.items.some((item, index) => item.item_id !== batchIds[index])) {
            throw new Error("本機服務未回傳完整的批次資料。請重新掃描資料集後再試。");
          }
          if (!recordedModel && value.items.some((item) => item.status === "ready" || item.status === "empty")) {
            recordedModel = true;
            if (!isExtension) setRecentModels(rememberModel({ ...profile, name: value.model_name, ...(floor != null ? {floor} : {}), ...(nms && iou != null ? {iou} : {}) }));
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
          setExtensionId("");
          if (next === "classifier") setTask("classification");
          setExistingPolicy("skip");
          setIncludeApproved(false);
          setTrusted(false);
          clearPreview(true);
        }}><option value="yolo">Ultralytics YOLO</option><option value="classifier">PyTorch 分類器</option><option value="python">自訂 Python</option><option value="extension">已授權預測外掛</option></select></label>
        {openExtensions && isExtension && <button className="text-action" type="button" onClick={openExtensions}>管理 Python 預測外掛 ↗</button>}
        {!isExtension && provider !== "classifier" && <label className="field-label">推論類型<select aria-label="推論類型" value={task} onChange={(event) => {
          setTask(event.target.value as ModelTask);
          setExistingPolicy("skip");
          setIncludeApproved(false);
          clearPreview(true);
        }}><option value="detection">框選與分割</option><option value="classification">整張圖片分類</option></select></label>}
      </div>
      {isExtension ? <>
        <label className="field-label">預測外掛<select value={extensionId} aria-label="預測外掛" onChange={event=>{
          const id=event.target.value;
          const manifest=access?.[id]?.entry.manifest;
          setExtensionId(id);
          setTask(manifest?.task ?? "detection");
          setParams(defaults(manifest?.parameters ?? {}));
          setExistingPolicy("skip");
          setIncludeApproved(false);
          clearPreview(true);
        }}>
          <option value="">選擇預測外掛</option>
          {Object.values(access ?? {}).filter(({entry})=>entry.manifest.kind==="predict").map(({entry})=>
            <option key={entry.extension_id} value={entry.extension_id}>{entry.manifest.name} · {entry.digest.slice(0,8)}</option>)}
        </select></label>
        {plugin && <ExtensionParameters key={plugin.digest} schema={plugin.manifest.parameters} initial={params ?? undefined}
          onChange={value=>{setParams(value); clearPreview();}}/>}
      </> : <>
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
      <label className="field-label">推論輸入
        <select aria-label="推論輸入" value={stale ? "stale" : input?.recipe_id ?? ""} onChange={event=>{
          setInput(recipes.find(r=>r.recipe_id===event.target.value));
          clearPreview();
        }}>
          <option value="">原圖</option>
          {stale && <option value="stale" disabled>版本已變更，請重新選擇</option>}
          {recipes.map(r=><option value={r.recipe_id} key={r.recipe_id}>{r.recipe.name} · v{r.version}</option>)}
        </select>
      </label>
      {cropped && <small>裁切結果只涵蓋選定範圍，不能用來判定整張圖沒有物件。</small>}
      {region && !classifies && geometry.length > 0 && <small>要在選取區域預框，請改用原圖或不含裁切、縮放、補邊的配方。</small>}
      {onRecipes && <button type="button" className="text-action" onClick={()=>void perform("更新配方清單…",async()=>{
        const fresh=await api.enhancements(manifestId);
        clearPreview();
        onRecipes(fresh.recipes);
      })}>更新配方清單</button>}
        <label className="field-label range-label">建議顯示門檻 <strong>{percent(confidence)}</strong>
          <input aria-label="建議顯示門檻" type="range" min="0" max="1" step="0.01" value={confidence} onChange={event=>{
            const next=Number(event.target.value);
            setConfidence(next); setFloor(old=>old===null ? null : Math.min(next,old)); clearPreview();
          }}/></label>
      {source && !classifies && <div className="flow-presets model-quick" aria-label="快速預框">
        <button type="button" disabled={!canRun || dirty || !selectedId} onClick={()=>{setScope("single");void runPreview([selectedId]);}}>目前影像預框</button>
        <button type="button" disabled={!canRun || dirty || !batchItems.length} onClick={()=>{
          setScope("filtered"); void runPreview(batchItems.map(item=>item.item_id));
        }}>批次預框（{batchItems.length} 張）</button>
        <button type="button" title="設定顯示門檻以涵蓋複查區間，保留更低的收集下限" onClick={()=>{
          setConfidence(reviewRange[0]/100); setFloor(old=>old===null ? null : Math.min(old,reviewRange[0]/100)); clearPreview();
        }}>顯示門檻設為 {reviewRange[0]}%</button>
      </div>}
      <details className="model-contract model-advanced"><summary>推論選項<span className="model-option-value">收集 {percent(floor ?? confidence)} · 顯示 {percent(confidence)}</span></summary>
        <label className="field-label range-label">收集下限 <strong>{percent(floor ?? confidence)}</strong>
          <input aria-label="收集下限" type="range" min="0" max={confidence} step="0.01" value={floor ?? confidence}
            onChange={event=>{setFloor(Number(event.target.value)); clearPreview();}}/></label>
        {nms && <>
          <label className="checkbox-row"><input type="checkbox" checked={iou!==null}
            onChange={e=>{setIou(e.target.checked ? .7 : null); clearPreview();}}/>自訂 NMS IoU</label>
          {iou!==null && <label className="field-label range-label">IoU <strong>{percent(iou)}</strong>
            <input type="range" aria-label="NMS IoU" min="0" max="1" step="0.01" value={iou}
              onChange={e=>{setIou(e.target.valueAsNumber); clearPreview();}}/></label>}
        </>}
        <p className="model-help">低於顯示門檻的候選只留在紀錄中。這兩個設定不會改變警報規則。</p>
        {classifies ? <label className="checkbox-row model-check"><input type="checkbox" checked={existingPolicy === "replace"} onChange={(event) => {
          setExistingPolicy(event.target.checked ? "replace" : "skip");
          setIncludeApproved(false);
          clearPreview();
        }} /><span>允許更換已有的影像分類</span></label> : <label className="field-label">處理既有物件標注<select value={existingPolicy} onChange={(event) => {
          setExistingPolicy(event.target.value as ModelPreviewRequest["existing"]);
          setIncludeApproved(false);
          clearPreview();
        }}><option value="skip">略過已有標注的影像</option><option value="append">保留並追加建議</option><option value="replace" disabled={cropped}>覆蓋既有物件標注</option></select></label>}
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
      <label className="checkbox-row model-check"><input type="checkbox" checked={auto}
        disabled={!auto && (autoBlocked || dirty || !selectedId)} onChange={event=>{
          if(!event.target.checked) {stopAuto();return;}
          clearPreview();setAuto(true);
        }}/>自動預覽並預取後 5 張</label>
      {auto && <div className="model-help"><span role="status">{autoStatus}</span>
        <button type="button" className="text-action" disabled={dirty} onClick={()=>{prefetch.stop();setRetryAuto(n=>n+1);}}>重試目前影像</button>
        <button type="button" className="text-action" onClick={stopAuto}>取消預取</button>
        <p>只顯示建議。手動試跑後才能採納。</p></div>}
      <div className="model-commands">
        {region && !classifies && <button type="button" className="primary-button model-run"
          disabled={busy || readOnly || dirty || !canRun || !selectedId || geometry.length > 0}
          onClick={() => void runPreview([selectedId], region)}>在選取區域預框 · {region[2]-region[0]} × {region[3]-region[1]}（追加）</button>}
        <button ref={previewButton} className="primary-button model-run" type="button" disabled={Boolean(previewBlocker)} aria-describedby={previewBlocker ? "model-run-cue" : undefined} onClick={() => void runPreview(previewIds)}>
          {scope === "single" ? "試跑並預覽此圖" : scope === "page" ? `預覽所選頁面 ${previewIds.length} 張` : `預覽這批 ${previewIds.length} 張`}
        </button>
        <button className="secondary-button model-run" type="button" disabled={auto || !canRun || dirty || !datasetItems.length} onClick={() => void runDataset()}>
          對整個資料集預標注（{datasetItems.length} 張）
        </button>
        {previewBlocker && <p id="model-run-cue" className="model-run-cue">{previewBlocker}</p>}
        {source && !isExtension && <button className="text-action model-check-button" type="button" onClick={() => void checkSetup()}>檢查模型設定</button>}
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
        <span title={preview.recipe_digest ?? undefined}>輸入 · {input ? input.recipe.name+" v"+input.version : "原圖"}</span>
        <span className="model-preview-count">{preview.items.length} 張影像</span>
      </div>}
      {!preview.demo && !result && <div className="model-preview-filters" aria-label={preview.items.length > 1 ? "預覽結果篩選" : "預覽結果"} role="group">
        {preview.items.length > 1 && <button type="button" className="quiet-button" aria-pressed={previewFilter === "all"} onClick={() => setPreviewFilter("all")}>全部 {preview.items.length}</button>}
        {(Object.keys(STATUS) as PreviewStatus[]).filter((status) => previewCounts[status] > 0).map((status) => preview.items.length > 1
          ? <button type="button" className="quiet-button" key={status} data-result={status} aria-pressed={previewFilter === status} onClick={() => setPreviewFilter(status)}>{STATUS[status]} {previewCounts[status]}</button>
          : <span key={status} data-result={status}>{STATUS[status]} {previewCounts[status]}</span>)}
      </div>}
      {reviewQueue.length>0 && <div className="review-overview">
        <div aria-live="polite"><strong>待確認 {undecided}</strong><span>已選 {accepted}</span><span>已拒絕 {reviewQueue.length-undecided-accepted}</span></div>
        <div className="review-bar" aria-hidden="true">
          <i style={{width:100*accepted/reviewQueue.length+"%"}}/>
          <i style={{width:100*(reviewQueue.length-undecided-accepted)/reviewQueue.length+"%"}}/>
        </div>
        <button type="button" className="secondary-button" disabled={!undecided || busy || dirty || readOnly} onClick={nextUndecided}>
          {undecided ? "下一個待確認 →" : "已逐項確認"}
        </button>
      </div>}
        {individual && !result && activeRow && <fieldset className="candidate-picker review-list" disabled={busy || dirty || readOnly}>
          <legend>目前影像 · 逐項確認</legend>
          <div className="review-scroller" onKeyDown={e=>{
            if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || !(e.target instanceof HTMLInputElement)) return;
            const keys = [...reviewRows.current.keys()];
            const index = keys.findIndex(key=>reviewRows.current.get(key)===e.target);
            if (index<0 || !["ArrowDown","ArrowUp","x","X"].includes(e.key)) return;
            e.preventDefault();
            e.stopPropagation();
            if (e.key.toLowerCase()==="x") {
              const id=keys[index];
              decide(activeDecisions?.[id]==="reject" ? "pending" : "reject",id);
            } else {
              reviewRows.current.get(keys[(index+(e.key==="ArrowDown"?1:-1)+keys.length)%keys.length])?.focus();
            }
          }}>
          {suggestions(activeRow).map((c,index)=>{
            const id=String(c.candidate_id);
            const state=activeDecisions?.[id] ?? "pending";
            const label=mapping.get(c.label);
            const kind="shape_type" in c ? c.shape_type==="polygon" ? "多邊形" : "框" : "分類";
            return <div key={id} className="decision-row" data-active={focused===id} data-state={state}>
              <label>
                <input type="checkbox" aria-label={`採納候選物件 ${index+1} ${c.label}`} checked={state==="accept"}
                  ref={el=>{if(el) reviewRows.current.set(id,el); else reviewRows.current.delete(id);}}
                  onFocus={()=>setFocused(id)} onChange={e=>{setFocused(id);decide(e.target.checked?"accept":"pending",id);}}/>
                <span className="review-label"><strong>{index+1} · {c.label}{label!==c.label && <> → {label===undefined ? "未對應" : label ?? "略過"}</>}</strong>
                  <small>{kind} · {state==="accept" ? "已選" : state==="reject" ? "已拒絕" : "待確認"}</small>
                </span>
                <span className="review-score" title={percent(c.score)}>{percent(c.score,2)}
                  {c.score!=null && <i aria-hidden="true"><b style={{width:100*c.score+"%"}}/></i>}
                </span>
              </label>
              <button className="text-action" type="button" aria-label={`${state==="pending"?"拒絕":"復原"}候選 ${index+1}`}
                onClick={()=>{setFocused(id);decide(state==="pending"?"reject":"pending",id);}}>{state==="pending"?"拒絕":"復原"}</button>
            </div>;
          })}
          </div>
          <small>↑ ↓ 切換 · 空白鍵勾選 · X 拒絕或復原</small>
        </fieldset>}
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
      {preview.run_id && !preview.demo && !result && <label className="field-label">審閱方式
        <select disabled={busy || readOnly || dirty} value={whole?"whole":"individual"} onChange={e=>{
          setWhole(e.target.value==="whole"); setKept({}); setDecisions({}); setFocused("");
        }}><option value="individual">逐項確認</option><option value="whole">整張套用</option></select>
      </label>}
      {individual && !result && readyIds.length>0 && !classificationPreview &&
        <ScoreReview key={preview.preview_id} preview={preview} decisions={decisions} defaults={reviewRange}
          threshold={confidence} active={{ item: selectedId, id: focused }} disabled={busy || dirty || readOnly}
          jump={jumpCandidate}
          mark={targets=>setDecisions(prev=>{
            const rows = { ...(prev.preview === preview.preview_id ? prev.rows : {}) };
            const updated = new Set<string>();
            for (const {item,id} of targets) {
              if (!updated.has(item)) { rows[item] = { ...rows[item] }; updated.add(item); }
              rows[item][id] = "accept";
            }
            return { preview: preview.preview_id, rows };
          })}/>}
      {individual && !result && readyIds.length>0 && <div className="model-batch-selection">
        <strong>整批 · {readyIds.length} 張</strong>
        <button type="button" className="text-action" disabled={busy || dirty || readOnly} onClick={()=>decide("accept")}>全部採納</button>
        <button type="button" className="text-action" disabled={busy || dirty || readOnly} onClick={()=>decide("reject")}>全部拒絕</button>
        <button type="button" className="text-action" disabled={busy || dirty || readOnly} onClick={()=>decide("pending")}>復原決定</button>
      </div>}
      {!individual && !preview.demo && !result && readyIds.length > 1 && <div className="model-batch-selection">
        <span>已勾選 {checkedIds.length} / {readyIds.length} 張</span>
        <button className="text-action" type="button" disabled={busy || readOnly} onClick={() => setCheckedIds(checkedIds.length === readyIds.length ? [] : readyIds)}>
          {checkedIds.length === readyIds.length ? "清除勾選" : "勾選本批可套用"}
        </button>
      </div>}
      {!preview.demo && !result && <ul className="model-rows" aria-label="預覽影像">
        {filteredPreviewItems?.map((item) => <li key={item.item_id} data-current={selectedId === item.item_id}>
          <div className="model-row">
            {!individual && item.status === "ready" && <input type="checkbox" aria-label={`套用 ${item.name}`} disabled={busy} checked={checkedIds.includes(item.item_id)} onChange={(event) => {
              const checked = event.target.checked;
              setCheckedIds((prior) => checked ? [...prior, item.item_id] : prior.filter((id) => id !== item.item_id));
            }} />}
            <button className="text-action" type="button" disabled={busy} aria-current={selectedId === item.item_id ? "true" : undefined} onClick={() => onSelectItem(item.item_id)}>{item.name}</button>
            <span data-result={item.status}>{item.classification ? `${item.classification.label} · ${Math.round(item.classification.score * 100)}%`
              : item.status === "ready" ? `${item.predictions.length} 個建議` : STATUS[item.status]}</span>
          </div>
          {item.coverage && <p className="model-help">{coverageDescription(item)}</p>}
          {item.run_status==="ready" && !item.predictions.length && !item.classification &&
            <p className="model-help">有候選，未達顯示門檻</p>}
          {item.history_error && <p role="alert" className="model-error">{item.history_error}</p>}
          {item.classification && item.previous_classification && <p className="model-help">原有分類：{item.previous_classification}</p>}
          {item.overwrites_approved && <p className="model-help">已核准 · 套用後需重新審核</p>}
          {item.message && <p className={item.status === "error" ? "model-error" : "model-help"}>{item.message}</p>}
        </li>)}
      </ul>}
      {!preview.demo && !result && <>
        {!individual && activeRow && !classificationPreview && !replacingObjects && !preview.demo && !result &&
          <fieldset className="candidate-picker" disabled={busy || readOnly}>
            <legend>{previewRegion ? "區域預框" : "目前影像"} · 保留的物件</legend>
            {activeRow.predictions.map((shape, index) => {
              const indices = candidateIndices ?? [];
              return <label key={index}><input type="checkbox" checked={candidateSet.has(index)}
                aria-label={`保留候選物件 ${index+1} ${shape.label}`}
                onChange={e => {
                  const next = e.target.checked ? [...indices, index].sort((a,b) => a-b) : indices.filter(i => i !== index);
                  setKept({ ...kept, [activeRow.item_id]: next });
                }} />{index+1} · {shape.label} {typeof shape.score === "number" && Math.round(shape.score*100)+"%"}</label>;
            })}
            <small>取消勾選可隱藏並略過物件。套用後可在畫布調整。</small>
          </fieldset>}
        <div className="review-apply">
        {applyBlocker && <p id="model-apply-cue" className="model-run-cue">{applyBlocker}</p>}
        {individual && <p className="model-help" aria-live="polite">已選 {applyRows.length} 張 · {proposalCount} 個建議</p>}
        {replacingObjects && <p className="model-help">將覆蓋 {previousCount} 個既有圖形</p>}
        <button className="primary-button model-run" type="button" disabled={busy || readOnly || Boolean(applyBlocker)} aria-describedby={applyBlocker ? "model-apply-cue" : undefined} onClick={() => void applyPreview()}>
          套用到 {applyRows.length} 張影像
        </button>
        </div>
      </>}
      {result && <div role="status" className="model-status">已套用 {result.applied} 張（{result.detected} 個{classificationPreview ? "分類" : "建議"}），略過 {result.skipped} 張，失敗 {result.errors} 張。
        <details><summary>逐圖結果</summary>
          {preview.items.map(item=>{
            const saved=result.items.find(r=>r.item_id===item.item_id);
            const status=saved?.status ?? (item.status==="error" ? "error" : "skipped");
            return <div key={item.item_id}>{item.name} · {status==="applied" ? "已套用" : status==="error" ? "失敗" : "已略過"} {saved?.message ?? item.message}</div>;
          })}
        </details>
      </div>}
      {Array.from(new Set(retryIds)).map(id=><button type="button" className="text-action" key={id}
        disabled={busy || dirty || readOnly || !canRun} onClick={()=>void runPreview([id],previewRegion ?? undefined)}>
        重試 {preview.items.find(i=>i.item_id===id)?.name ?? id}</button>)}
      {retryIds.length > 1 && <button className="secondary-button model-run" type="button" disabled={busy || readOnly || dirty || !canRun} onClick={() => void runPreview(retryIds, previewRegion ?? undefined)}>重試 {retryIds.length} 張失敗影像</button>}
    </div>}
    <details className="model-contract model-history" onToggle={e=>setHistoryOpen(e.currentTarget.open)}>
      <summary>候選紀錄</summary>
      {historyOpen && <PredictionHistory key={manifestId} manifest={manifestId} item={selectedId}
        refreshKey={preview?.run_id ?? datasetRun?.processed} disabled={busy || readOnly}
        labels={labels} classifications={classificationLabels}
        removed={id=>{if (id===preview?.run_id) clearPreview();}} />}
    </details>
  </section>;
}

function percent(value: number | null | undefined, maximumFractionDigits=10) {
  return value == null ? "未知" : new Intl.NumberFormat("zh-TW",{style:"percent",maximumFractionDigits}).format(value);
}

function coverageDescription(row: Pick<PreviewItem,"candidate_floor"|"coverage">) {
  const title = {partial:"部分覆蓋",complete:"完整覆蓋",unknown:"覆蓋未知"}[row.coverage ?? "unknown"];
  return `${title} · 實際下限 ${percent(row.candidate_floor)}`;
}

function PredictionHistory({manifest,item,refreshKey,disabled,removed,labels,classifications}:{
  manifest:string; item:string; refreshKey?:string|number; disabled:boolean; removed:(id:string)=>void;
  labels:string[];classifications:string[];
}) {
  const [runs,setRuns]=useState<PredictionSummary[]>([]);
  const [run,setRun]=useState("");
  const [row,setRow]=useState<PredictionRun>();
  const [error,setError]=useState("");
  const [saving,setSaving]=useState(false);
  useEffect(()=>{
    let current=true;
    api.predictionRuns(manifest).then(({runs})=>{
      if (!current) return;
      setRuns(runs);
      setRun(runs[0]?.run_id ?? "");
    }).catch(err=>{if(current) setError(errorMessage(err));});
    return ()=>{current=false;};
  },[manifest,refreshKey]);
  useEffect(()=>{
    if (!run || !item) return;
    let current=true;
    setError("");
    setRow(undefined);
    api.predictionDetail(manifest,run,item).then(value=>{if(current) setRow(value);})
      .catch(err=>{if(current) setError(err.status===404 ? "這一批沒有目前影像的紀錄。" : errorMessage(err));});
    return ()=>{current=false;};
  },[manifest,run,item]);
  const detail=row?.run_id===run && row.item_id===item ? row : undefined;
  const targets=detail?.task==="classification" ? classifications : labels;
  async function remove() {
    if (!window.confirm("刪除此批所有影像的候選紀錄？相關預覽會失效，已儲存的標註會保留。")) return;
    setSaving(true);
    try {
      await api.removePredictionRun(manifest,run);
      const remaining=runs.filter(r=>r.run_id!==run);
      setRuns(remaining); setRun(remaining[0]?.run_id ?? ""); setError(""); removed(run);
    } catch(err) { setError(errorMessage(err)); }
    finally {setSaving(false);}
  }
  return <>
    {error && <p role="status">{error}</p>}
    {!runs.length && !error && <p>尚無候選紀錄</p>}
    {runs.length>0 && <label className="field-label">推論批次<select disabled={saving} value={run} onChange={e=>setRun(e.target.value)}>
      {runs.map(r=><option key={r.run_id} value={r.run_id}>{r.model_id} · {new Date(r.created_at).toLocaleString()} · {r.item_count} 張</option>)}
    </select></label>}
    {detail && <>
      <p>{coverageDescription(detail)} · {detail.status==="ready" ? `${detail.candidates.length} 筆候選` : STATUS[detail.status]}</p>
      <ol>{detail.candidates.map(c=><li key={c.candidate_id}>{c.label} · {percent(c.score)}</li>)}</ol>
      {detail.candidates.length>0 && <fieldset disabled={disabled || saving}>
        <legend>批次類別對應</legend>
        {Array.from(new Set(detail.candidates.map(c=>c.label))).map(label=>{
          const mapped=Object.hasOwn(detail.label_map,label) ? detail.label_map[label] : undefined;
          return <label className="field-label" key={label}>{label}
            <select value={mapped===null ? "ignore" : mapped===undefined ? "" : "label:"+mapped}
              onChange={e=>{
                const label_map={...detail.label_map};
                if(!e.target.value) delete label_map[label];
                else label_map[label]=e.target.value==="ignore" ? null : e.target.value.slice(6);
                setRow({...detail,label_map});
              }}>
              <option value="">未對應</option><option value="ignore">略過</option>
              {(targets.length ? targets : [label]).map(t=><option key={t} value={"label:"+t}>{t}</option>)}
            </select>
          </label>;
        })}
        <button type="button" className="quiet-button" onClick={async()=>{
          setSaving(true);
          try { await api.mapPredictionLabels(manifest,run,detail.label_map); setError("已保存類別對應，原始候選與標註不變。"); }
          catch(err) { setError(errorMessage(err)); } finally {setSaving(false);}
        }}>只保存對應</button>
      </fieldset>}
    </>}
    {run && <button type="button" disabled={disabled || saving} className="text-action" onClick={remove}>刪除此批紀錄</button>}
  </>;
}
