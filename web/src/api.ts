import type { WorkPosition, Shape, MaskPatch, WorkState, WorkAction, WorkDecision, Annotation, ExportHistoryEntry, ExportPolicy, ExportResult, ExportScope, IwiscTask, IwiscTenant, Item, LabelAnalysis, LinkedIwiscTask, LocalSourcePreview, Manifest, PendingLvHandoff, RemoteDataset, Workspace } from "./types";
import { getApiBase } from "./host";
import type { PredictionSummary, PredictionRun, ModelApplyRequest, ModelApplyResult, ModelPreview, ModelPreviewRequest, ModelSetup } from "./modelPreview";
import type { ConfidenceOptions } from "./confidenceFilter";

type LocalSession = {
  token: string;
  capabilities?: { pick_directory?: boolean; pick_video?: boolean; requires_folder_grant?: boolean };
};
export type AnnotationDetail = {
  item: Item;
  annotation: Annotation;
  image_revision: string;
  revision: string;
  work_revision?: string;
  annotation_read_only_reason?: string;
};
type AnnotationSaveResult = {
  saved: boolean;
  shape_count: number;
  revision: string;
  work_revision?: string;
  work_state?: WorkState;
  work_reason?: string;
} & Partial<Pick<Item, "review_status" | "review_negative" | "review_comment" | "reviewer" | "reviewed_at">>;

function requireRevision(revision: unknown): asserts revision is string {
  if (typeof revision !== "string" || !/^[0-9a-f]{64}$/.test(revision)) {
    throw new Error("無法確認標注版本，請先檢查本機服務並重新載入影像。");
  }
}

export type DirectoryPurpose = "dataset" | "export" | "model";
type LocalFilePurpose = "model" | "classifier" | "script" | "interpreter" | "executable";
let sessionPromise: Promise<LocalSession> | undefined;

function localSession(): Promise<LocalSession> {
  sessionPromise ??= getApiBase()
    .then((base) => fetch(`${base}/api/session`))
    .then(async (response) => {
      if (!response.ok) throw Object.assign(new Error("無法連線到本機 ANnoTation 服務"), { status: response.status });
      const value = (await response.json()) as LocalSession;
      if (!value.token) throw new Error("本機工作階段未準備完成");
      return value;
    })
    .catch((error: unknown) => {
      sessionPromise = undefined;
      throw error;
    });
  return sessionPromise;
}

async function sessionToken(): Promise<string> {
  return (await localSession()).token;
}

// Prepare before pagehide so closing the host frame needs no async token lookup.
export async function viewerCleanup() {
  const [base, token] = await Promise.all([getApiBase(), sessionToken()]);
  return (manifest: string) => {
    void fetch(base + "/api/projects/viewer-session/close", {
      method: "POST", keepalive: true, body: JSON.stringify({ manifest }),
      headers: { "Content-Type": "application/json", "X-Annotation-Token": token },
    }).catch(() => {});
  };
}

export async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const token = await sessionToken();
  const base = await getApiBase();
  const headers = new Headers(init.headers);
  headers.set("X-Annotation-Token", token);
  if (init.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  const response = await fetch(`${base}${path}`, { ...init, headers });
  if (!response.ok) {
    const value = (await response.json().catch(() => null)) as { error?: unknown } | null;
    const message = typeof value?.error === "string" && value.error ? value.error : `請求失敗（${response.status}）`;
    throw Object.assign(new Error(message), { status: response.status });
  }
  if (response.status === 204) return undefined as T;
  return (await response.json()) as T;
}

async function getImageResponse(path: string, signal?: AbortSignal): Promise<Response> {
  signal?.throwIfAborted();
  const token = await sessionToken();
  const base = await getApiBase();
  signal?.throwIfAborted();
  const response = await fetch(`${base}${path}`, { headers: { "X-Annotation-Token": token }, signal });
  if (!response.ok) {
    const value = (await response.json().catch(() => ({}))) as { error?: string };
    throw new Error(value.error || "無法讀取圖片");
  }
  return response;
}

async function loadItemImageUrl(manifestId: string, itemId: string, kind: "image" | "thumbnail", signal?: AbortSignal) {
  const response = await getImageResponse(
    `/api/manifests/${encodeURIComponent(manifestId)}/items/${encodeURIComponent(itemId)}/${kind}`, signal,
  );
  const image = await response.blob();
  signal?.throwIfAborted();
  return { url: URL.createObjectURL(image), imageRevision: response.headers.get("X-Image-Revision") };
}

function segmentationHandoffPath(manifestId: string, itemId: string) {
  return `/api/manifests/${encodeURIComponent(manifestId)}/items/${encodeURIComponent(itemId)}/segmentation-handoff`;
}

export const loadVersionedImageUrl = (manifestId: string, itemId: string, signal?: AbortSignal) =>
  loadItemImageUrl(manifestId, itemId, "image", signal);

export const loadImageUrl = async (manifestId: string, itemId: string, signal?: AbortSignal) =>
  (await loadVersionedImageUrl(manifestId, itemId, signal)).url;

export const loadThumbnailUrl = async (manifestId: string, itemId: string, signal: AbortSignal) =>
  (await loadItemImageUrl(manifestId, itemId, "thumbnail", signal)).url;

export type SamCapabilities = { box: boolean; points: boolean; mask_prompt: boolean; reasons: string[] };
export type SamPoint = { x: number; y: number; kind: "fg" | "bg" };
export type SamPrompt = {
  request_id: string; revision: string; points: SamPoint[];
  roi_xyxy?: [number, number, number, number]; previous_id?: string; seed_shape_index?: number;
};
export type SamProposal = {
  request_id: string; revision: string; proposal_id: string; mask_patch: MaskPatch; score?: number; provider: string;
};

function samPath(manifest: string, item: string) {
  return `/api/manifests/${encodeURIComponent(manifest)}/items/${encodeURIComponent(item)}/sam`;
}

export type EnhancementOp = "brightness" | "contrast" | "sharpness" | "saturation" | "gamma" | "gaussian"
  | "grayscale" | "invert" | "equalize" | "edges" | "clahe" | "gamma_inverse" | "crop" | "resize" | "pad";
export type EnhancementStep = { version?: 1; enabled: boolean } & (
  { op: EnhancementOp; params: Record<string, number> }
  | {op:"python";extension_id:string;digest:string;params:Record<string,number|boolean|string>});
export type Recipe = { schema: 1 | 2; name: string; steps: EnhancementStep[] };
type RecipeGeometry = {
  input_size: [number, number]; output_size: [number, number];
  affine: [number, number, number, number, number, number]; valid_box: [number, number, number, number];
};
export type RecipeTrace = RecipeGeometry & {
  schema: number; algorithm: string; bit_depth: number; channels: string; coordinate_space: string;
  raw_size: [number, number]; source_mode: string; exif_orientation: number; displayed_to_raw: number[];
  steps: Array<RecipeGeometry & {op: string; version: number; enabled: boolean; formula: string; quantization: string}>;
};
type EnhancementPreview = {blob: Blob; converted: boolean; trace?: RecipeTrace; digest?: string | null};
export type SavedRecipe = { recipe_id: string; version: number; recipe_digest: string | null; recipe: Recipe };
export type RecipeList = { recipes: SavedRecipe[]; display_recipe_id: string | null; clahe_available: boolean };

const enhancementPath = (manifest: string) => `/api/manifests/${encodeURIComponent(manifest)}/enhancements`;
export type ParameterSpec =
  | {type:"integer"|"number";min:number;max:number;step:number;default:number}
  | {type:"boolean";default:boolean}
  | {type:"enum";choices:string[];default:string};
export type ExtensionEntry = {
  extension_id:string; digest:string; environment_label:string;
  manifest:{api_version:1; id:string; name:string; version:string; kind:"enhance"|"predict"|"inspect";
    parameters:Record<string,ParameterSpec>; task?:"classification"|"detection"};
};
export type ExtensionSource = {source_id:string;name:string};
export type ExtensionInput = ({script_ref:string}|{source_id:string}) & {python_path?:string;confirm_update?:boolean};
export type ExtensionTarget={manifest:string;item:string;revision:string};
export type ExtensionAccess={entry:ExtensionEntry;permit_id:string};
export function recipePermits(recipe:Recipe, access:Record<string,ExtensionAccess> = {}):Record<string,string> {
  const permits:Record<string,string>={};
  for (const step of recipe.steps) {
    if (!step.enabled || step.op!=="python") continue;
    const grant=access[step.extension_id];
    if (grant?.entry?.digest===step.digest) permits[step.extension_id]=grant.permit_id;
  }
  return permits;
}
export type TrialResult={revision:string;kind:ExtensionEntry["manifest"]["kind"];image?:Blob;result:{
  issues?:{code?:string;severity?:string;message:string;shape_index?:number}[];
  predictions?:Shape[]; classification?:{label:string;score:number}|null; preview_id?:string;
}};
export type QualityIssue={
  issue_id:string;code:string;message:string;severity:string;shape_indices:number[];
  evidence:Record<string,string|number>;dismissed:boolean;
};
export type QualityRow={
  item_id:string;work_revision:string|null;status:"complete"|"partial"|"error";issues:QualityIssue[];
  unavailable_rules:Record<string,string>;
};
export type QualityRequest={
  item_ids:string[];rules:string[];params:Record<string,number>;run_id?:string;
  extension?:{extension_id:string;digest:string;permit_id:string;params:Record<string,number|string|boolean>};
};

export type QueueKind="mixed"|"near_threshold"|"empty_run"|"unlabeled"|"rare"|"similar"|"outlier"|"possible_false_negative"|"possible_false_positive"|"possible_missing_label"|"disagreement";
export type SampleQuery={
  kind:QueueKind;deduplicate?:boolean;run_id?:string;compare_run_id?:string;operator?:"gt"|"gte";
  lower?:number;upper?:number;alarm?:number;seed_item_id?:string;rare_max_images?:number;limit?:number;
};
type QueueModel={model_id?:string;floors?:number[]};
type QueueBox={label:string;score:number;candidate_id:string;bounds:number[]};
type QueueEvidence={
  count?:number;highest?:number;gap?:number;score?:number;distance?:number;counts?:Record<string,number>;
  issues?:(QualityIssue & {labels:string[]})[];differences?:{a?:QueueBox;b?:QueueBox;iou?:number}[];
};
export type SampleResult={
  total:number;unavailable:{item_id:string;reason:string}[];
  source:SampleQuery & QueueModel & {counts?:number[];missing?:string[];duplicates?:number;compare?:QueueModel;disabled?:string;partial?:boolean;method?:string;batch_id?:string;covered?:number};
  matches:{item_id:string;reason:string;rank_value?:number;evidence:QueueEvidence}[];
};

export const api = {
  sampleQueue:(manifest:string,body:SampleQuery,signal:AbortSignal)=>
    request<SampleResult>(`/api/manifests/${encodeURIComponent(manifest)}/sample-queues/query`,
      {method:"POST",body:JSON.stringify(body),signal}),
  qualityCheck:(manifest:string,body:QualityRequest,signal:AbortSignal)=>
    request<{items:QualityRow[]}>(`/api/manifests/${encodeURIComponent(manifest)}/quality/check`,
      {method:"POST",body:JSON.stringify(body),signal}),
  qualityDisposition:(manifest:string,item_id:string,issue_id:string,expected_work_revision:string,dismissed:boolean)=>
    request<{issue_id:string;dismissed:boolean}>(`/api/manifests/${encodeURIComponent(manifest)}/quality/disposition`,
      {method:"PUT",body:JSON.stringify({item_id,issue_id,expected_work_revision,dismissed})}),
  predictionHeatmap:async (manifest:string,item:string,preview:string,signal:AbortSignal)=>{
    const path="/api/manifests/"+encodeURIComponent(manifest)+"/items/"+encodeURIComponent(item)+"/heatmaps/"+encodeURIComponent(preview);
    return (await getImageResponse(path,signal)).blob();
  },
  authorizeExtension:(extension_id:string,digest:string)=>request<{permit_id:string}>("/api/extensions/authorize",
    {method:"POST",body:JSON.stringify({extension_id,digest,trust_local_script:true})}),
  revokeExtension:(permit_id:string)=>request<{revoked:boolean}>("/api/extensions/revoke",
    {method:"POST",body:JSON.stringify({permit_id})}),
  tryExtension:async({manifest,item,revision}:ExtensionTarget,{entry,permit_id}:ExtensionAccess,
                     params:Record<string,unknown>,signal:AbortSignal):Promise<TrialResult>=>{
    const base=`/api/manifests/${encodeURIComponent(manifest)}/items/${encodeURIComponent(item)}/extensions`;
    const data=await request<TrialResult>(base+"/preview",{method:"POST",signal,
      body:JSON.stringify({revision,extension_id:entry.extension_id,digest:entry.digest,permit_id,params})});
    if(data.revision!==revision || data.kind!==entry.manifest.kind) throw new Error("試跑版本不符，請重新載入。");
    if(data.kind!=="enhance") return data;
    const key=data.result.preview_id;
    if (!key || !/^[a-f0-9]{32}$/.test(key)) throw new Error("試跑預覽無效，請重試。");
    try {
      return {...data,image:await (await getImageResponse(base+"/"+key,signal)).blob()};
    } finally {
      void request(base+"/"+key+"/close",{method:"POST",body:"{}"}).catch(()=>{});
    }
  },
  extensions:()=>request<{extensions:ExtensionEntry[]}>("/api/extensions"),
  discoverExtensions:(body:Record<string,string>)=>request<{sources:ExtensionSource[]}>("/api/extensions/discover",
    {method:"POST",body:JSON.stringify(body)}),
  registerExtension:(body:ExtensionInput)=>request<ExtensionEntry>("/api/extensions/register",
    {method:"POST",body:JSON.stringify(body)}),
  removeExtension:(extension_id:string,digest:string)=>request<{removed:boolean}>("/api/extensions/remove",
    {method:"POST",body:JSON.stringify({extension_id,digest})}),
  previewEnhancement: async (manifest: string, item: string, image_revision: string, recipe: Recipe,
    sequence: number, signal: AbortSignal, access?:Record<string,ExtensionAccess>, view?: "output"): Promise<EnhancementPreview> => {
    const base = `/api/manifests/${encodeURIComponent(manifest)}/items/${encodeURIComponent(item)}/enhancements`;
    const data = await request<{ image_revision: string; sequence: number; preview_id: string; converted_to_rgb8: boolean;
      trace?: RecipeTrace; recipe_digest?: string | null; view?: "canvas" | "output" }>(
      base + "/preview", {method:"POST",signal,body:JSON.stringify({image_revision,recipe:{...recipe,name:recipe.name.trim() || "未命名"},sequence,view,permits:recipePermits(recipe,access)})});
    if ((view === "output" ? data.view !== "output" : data.view === "output") ||
        data.image_revision !== image_revision || data.sequence !== sequence || !/^[a-f0-9]{32}$/.test(data.preview_id)) {
      throw new Error("預覽與目前影像版本不符，請重新載入。");
    }
    const response = await getImageResponse(base + "/" + data.preview_id, signal);
    const blob = await response.blob();
    signal.throwIfAborted();
    return {blob, converted:data.converted_to_rgb8, trace:data.trace, digest:data.recipe_digest};
  },
  enhancements: (manifest: string, signal?: AbortSignal) =>
    request<RecipeList>(enhancementPath(manifest), { signal }),
  saveEnhancement: (manifest: string, body: {recipe: Recipe; recipe_id?: string; version?: number}) =>
    request<SavedRecipe>(enhancementPath(manifest), { method: "POST", body: JSON.stringify(body) }),
  selectEnhancement: (manifest: string, display_recipe_id: string | null) =>
    request<{ display_recipe_id: string | null }>(enhancementPath(manifest), {
      method: "POST", body: JSON.stringify({display_recipe_id}),
    }),
  samCapabilities: (manifest: string, item: string, signal?: AbortSignal) =>
    request<SamCapabilities>(samPath(manifest, item) + "/capabilities", { signal }),
  samPropose: async (manifest: string, item: string, prompt: SamPrompt, signal?: AbortSignal) => {
    requireRevision(prompt.revision);
    const proposal = await request<SamProposal>(samPath(manifest, item) + "/proposals", {
      method: "POST", body: JSON.stringify(prompt), signal,
    });
    if (proposal.request_id !== prompt.request_id || proposal.revision !== prompt.revision || !proposal.proposal_id) {
      throw new Error("SAM 回覆與目前提示不符，請重新提示。");
    }
    return proposal;
  },
  samCancel: (manifest: string, item: string, requestId: string) =>
    request<{ cancelled: boolean }>(samPath(manifest, item) + "/cancel", {
      method: "POST", body: JSON.stringify({ request_id: requestId }), keepalive: true,
    }),
  confidencePreferences: (manifestId: string) => request<ConfidenceOptions>(
    `/api/manifests/${encodeURIComponent(manifestId)}/confidence-preferences`,
  ),
  saveConfidencePreferences: (manifestId: string, value: ConfidenceOptions) => request<ConfidenceOptions>(
    `/api/manifests/${encodeURIComponent(manifestId)}/confidence-preferences`,
    { method: "POST", body: JSON.stringify(value) },
  ),
  directoryPickerAvailable: async () => (await localSession()).capabilities?.pick_directory === true,
  requiresFolderGrant: async () => (await localSession()).capabilities?.requires_folder_grant,
  pickLocalDirectory: (purpose: DirectoryPurpose, defaultPath?: string) => request<{ path: string | null }>(
    "/api/pick-directory", { method: "POST", body: JSON.stringify({ purpose, default_path: defaultPath }) },
  ),
  videoPickerAvailable: async () => (await localSession()).capabilities?.pick_video === true,
  pickLocalVideo: () => request<{ path: string | null }>("/api/pick-video", { method: "POST" }),
  pickLocalFile: async (purpose: LocalFilePurpose, defaultPath?: string) => (await request<{ path: string | null }>(
    "/api/pick-file", { method: "POST", body: JSON.stringify({ purpose, default_path: defaultPath }) },
  )).path,
  manifests: () => request<{ manifests: Manifest[]; resume?: WorkPosition | null; annotation_auto_save?: boolean | null }>("/api/manifests"),
  saveAnnotationAutoSave: (enabled: boolean) => request<{ enabled: boolean }>(
    "/api/preferences/annotation-auto-save", { method: "POST", keepalive: true, body: JSON.stringify({ enabled }) }),
  rememberWork: (position: WorkPosition) => request<{ saved: true }>(
    `/api/manifests/${encodeURIComponent(position.manifest_id)}/resume`,
    { method: "POST", keepalive: true, body: JSON.stringify(position) }),
  renewFolder: (manifest: string, grantId: string) => request<{ folder_access: "authorized" }>(
    `/api/manifests/${encodeURIComponent(manifest)}/folder-access`,
    { method: "POST", body: JSON.stringify({ folder_grant_id: grantId }) }),
  previewLocalSource: (body: { folder_path?: string; folder_grant_id?: string; lv_handoff_id?: string; recursive: boolean; extensions: string[] }) =>
    request<LocalSourcePreview>("/api/sources/local/preview", { method: "POST", body: JSON.stringify(body) }),
  pendingLvHandoffs: () => request<{ handoffs: PendingLvHandoff[] }>("/api/sources/lv/pending"),
  remoteDatasets: (serviceUrl: string) =>
    request<{ datasets: RemoteDataset[] }>(`/api/sources/remote?${new URLSearchParams({ service_url: serviceUrl })}`),
  iwiscTenants: () => request<{ tenants: IwiscTenant[] }>("/api/sources/iwisc/tenants"),
  registerIwiscTenant: (body: Record<string, unknown>) =>
    request<IwiscTenant>("/api/sources/iwisc/tenants", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  iwiscTasks: (tenantId: string) =>
    request<{ tasks: IwiscTask[] }>(`/api/sources/iwisc/tasks?${new URLSearchParams({ tenant_id: tenantId })}`),
  completeIwiscTask: (manifestId: string, annotatedBy: string, finalClassification: string) =>
    request<{ task: LinkedIwiscTask; delivery: { status: string; error: boolean } }>(
      `/api/manifests/${encodeURIComponent(manifestId)}/iwisc/complete`,
      { method: "POST", body: JSON.stringify({ annotated_by: annotatedBy, new_classification: finalClassification || undefined }) },
    ),
  createDataset: (body: Record<string, unknown>) =>
    request<{ manifest_id: string; name: string; item_count: number; source_type?: string; iwisc_ant_id?: string | null; iwisc_task_id?: string | null }>("/api/manifests", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  workspace: (manifestId: string, body: Record<string, unknown>) =>
    request<Workspace>("/api/workspace", {
      method: "POST",
      body: JSON.stringify({ ...body, manifest_id: manifestId }),
    }),
  items: (manifestId: string, view: "workspace" | "review", filters = {}) =>
    request<{ items: Item[] }>(
      `/api/manifests/${encodeURIComponent(manifestId)}/items?${new URLSearchParams({ view, ...filters })}`,
    ),
  detail: (manifestId: string, itemId: string, signal?: AbortSignal) =>
    request<AnnotationDetail>(
      `/api/manifests/${encodeURIComponent(manifestId)}/items/${encodeURIComponent(itemId)}`,
      { signal },
    ),
  prepareSegmentationHandoff: async (manifestId: string, itemId: string, selectedShapeIndex: number | null, revision: string) => {
    requireRevision(revision);
    return request<{ task_id: string; annotation: Annotation }>(segmentationHandoffPath(manifestId, itemId), {
      method: "POST", headers: { "If-Match": `"${revision}"` }, body: JSON.stringify({ selected_shape_index: selectedShapeIndex }),
    });
  },
  segmentationHandoffImage: async (manifestId: string, itemId: string, taskId: string) =>
    (await getImageResponse(`${segmentationHandoffPath(manifestId, itemId)}/${encodeURIComponent(taskId)}/image`)).blob(),
  applySegmentationHandoff: (manifestId: string, itemId: string, taskId: string, annotation: Annotation, label: string) =>
    request<{ saved: boolean; label: string; first_shape_index?: number }>(`${segmentationHandoffPath(manifestId, itemId)}/${encodeURIComponent(taskId)}`, {
      method: "POST", body: JSON.stringify({ annotation, label }),
    }),
  saveAnnotation: async (manifestId: string, itemId: string, annotation: Annotation, revision: string) => {
    requireRevision(revision);
    const body = JSON.stringify(annotation);
    // Match server._MAX_BODY exactly, including UTF-8 metadata and JSON syntax.
    if (new TextEncoder().encode(body).byteLength > 10 * 1024 * 1024) {
      throw Object.assign(new Error("標注資料超過 10 MiB，尚未送出。"), { status: 413 });
    }
    const result = await request<AnnotationSaveResult>(
      `/api/manifests/${encodeURIComponent(manifestId)}/items/${encodeURIComponent(itemId)}/annotation`,
      { method: "PUT", headers: { "If-Match": `"${revision}"` }, body },
    );
    requireRevision(result?.revision);
    return result;
  },
  saveClassification: (manifestId: string, itemId: string, label: string) =>
    request<Partial<AnnotationSaveResult> & { classification: string }>(`/api/manifests/${encodeURIComponent(manifestId)}/items/${encodeURIComponent(itemId)}/classification`, {
      method: "PUT",
      body: JSON.stringify({ label }),
    }),
  decide: async (manifestId: string, itemId: string, action: WorkAction, revision: string, comment = "") => {
    requireRevision(revision);
    const result = await request<WorkDecision>(
      `/api/manifests/${encodeURIComponent(manifestId)}/items/${encodeURIComponent(itemId)}/review`, {
        method: "PUT", body: JSON.stringify({ action, expected_work_revision: revision, comment }),
      },
    );
    requireRevision(result?.work_revision);
    if (result.item_id !== itemId) throw new Error("回傳的影像不符，請重新載入比對。");
    return result;
  },
  review: (manifestId: string, itemId: string, status: string, comment = "", negative = false) =>
    request<Partial<WorkDecision> & { status: Item["review_status"]; comment: string; review_negative?: boolean; reviewer?: string; timestamp?: string }>(
      `/api/manifests/${encodeURIComponent(manifestId)}/items/${encodeURIComponent(itemId)}/review`, {
      method: "PUT",
      body: JSON.stringify({ status, comment, negative, ...(status === "pending" ? { clear_record: true } : {}) }),
    }),
  labels: (manifestId: string) =>
    request<LabelAnalysis>(`/api/manifests/${encodeURIComponent(manifestId)}/labels`),
  labelAction: (manifestId: string, action: string, body: Record<string, unknown>) =>
    request(`/api/manifests/${encodeURIComponent(manifestId)}/labels/${action}`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  exportPreview: (manifestId: string, formats: string[], policy: ExportPolicy, approvedOnly = false) =>
    request<ExportScope>(`/api/manifests/${encodeURIComponent(manifestId)}/exports/preview?${new URLSearchParams({
      formats: formats.join(","), policy, ...(approvedOnly ? { approved_only: "true" } : {}),
    })}`),
  export: (manifestId: string, body: Record<string, unknown>) =>
    request<ExportResult>(`/api/manifests/${encodeURIComponent(manifestId)}/exports`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  exports: (manifestId: string) =>
    request<{ exports: ExportHistoryEntry[] }>(
      `/api/manifests/${encodeURIComponent(manifestId)}/exports`,
    ),
  revealExport: (manifestId: string, exportId: string) =>
    request<{ opened: boolean }>(`/api/manifests/${encodeURIComponent(manifestId)}/exports/${encodeURIComponent(exportId)}/reveal`, {
      method: "POST", body: "{}",
    }),
  prelabel: (manifestId: string, body: Record<string, unknown>) =>
    request(`/api/manifests/${encodeURIComponent(manifestId)}/prelabel`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  uploadLocalModel: (file: File) =>
    request<{ model_ref: string; name: string; size_bytes: number }>(
      `/api/models/local?${new URLSearchParams({ filename: file.name })}`,
      { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: file },
    ),
  uploadPythonScript: (file: File) =>
    request<{ script_ref: string; name: string; size_bytes: number }>(
      `/api/models/python?${new URLSearchParams({ filename: file.name })}`,
      { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: file },
    ),
  checkModelSetup: (body: ModelSetup) => request<{ message: string }>("/api/models/check", {
    method: "POST",
    body: JSON.stringify(body),
  }),
  predictionRuns: (manifest:string) =>
    request<{runs:PredictionSummary[]}>(`/api/manifests/${encodeURIComponent(manifest)}/prediction-runs`),
  predictionDetail: (manifest:string, run:string, item:string) =>
    request<PredictionRun>(`/api/manifests/${encodeURIComponent(manifest)}/prediction-runs/${encodeURIComponent(run)}/items/${encodeURIComponent(item)}`),
  mapPredictionLabels: (manifest:string, run:string, label_map:PredictionRun["label_map"]) =>
    request<{label_map:PredictionRun["label_map"]}>(`/api/manifests/${encodeURIComponent(manifest)}/prediction-runs/${encodeURIComponent(run)}/label-map`,
      {method:"PUT",body:JSON.stringify({label_map})}),
  removePredictionRun: (manifest:string, run:string) =>
    request<{removed:number}>(`/api/manifests/${encodeURIComponent(manifest)}/prediction-runs/${encodeURIComponent(run)}/remove`,
      {method:"POST",body:JSON.stringify({confirm:true})}),
  demoModelPreview: (manifestId: string, itemId: string) =>
    request<ModelPreview>(`/api/manifests/${encodeURIComponent(manifestId)}/prelabel/demo`, {
      method: "POST",
      body: JSON.stringify({ item_id: itemId }),
    }),
  prefetchContext:(manifestId:string,body:ModelPreviewRequest,signal:AbortSignal)=>
    request<{model_digest:string;targets:import("./modelPrefetch").PreviewTarget[];ttl:number}>(
      `/api/manifests/${encodeURIComponent(manifestId)}/prelabel/context`,{method:"POST",body:JSON.stringify(body),signal}),
  previewModel: (manifestId: string, body: ModelPreviewRequest) =>
    request<ModelPreview>(`/api/manifests/${encodeURIComponent(manifestId)}/prelabel/preview`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  applyModel: (manifestId: string, body: ModelApplyRequest) =>
    request<ModelApplyResult>(`/api/manifests/${encodeURIComponent(manifestId)}/prelabel/apply`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  launchTool: (manifestId: string, itemId: string, tool: string, executableOverride = "") =>
    request<{ launched: boolean; managed_folder?: boolean }>(`/api/manifests/${encodeURIComponent(manifestId)}/items/${encodeURIComponent(itemId)}/launch`, {
      method: "POST",
      body: JSON.stringify({ tool, executable_override: executableOverride }),
    }),
};
