import type { Annotation, ExportHistoryEntry, ExportPolicy, ExportResult, ExportScope, IwiscTask, IwiscTenant, Item, LabelAnalysis, LinkedIwiscTask, LocalSourcePreview, Manifest, PendingLvHandoff, RemoteDataset, Workspace } from "./types";
import { getApiBase } from "./host";
import type { ModelApplyRequest, ModelApplyResult, ModelPreview, ModelPreviewRequest, ModelSetup } from "./modelPreview";

type LocalSession = { token: string; capabilities?: { pick_directory?: boolean; pick_video?: boolean } };
export type DirectoryPurpose = "dataset" | "export" | "model";
type LocalFilePurpose = "model" | "classifier" | "script" | "interpreter" | "executable";
let sessionPromise: Promise<LocalSession> | undefined;

function localSession(): Promise<LocalSession> {
  sessionPromise ??= getApiBase()
    .then((base) => fetch(`${base}/api/session`))
    .then(async (response) => {
      if (!response.ok) throw new Error("無法連線到本機 ANnoTation 服務");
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

export async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const token = await sessionToken();
  const base = await getApiBase();
  const headers = new Headers(init.headers);
  headers.set("X-Annotation-Token", token);
  if (init.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  const response = await fetch(`${base}${path}`, { ...init, headers });
  if (!response.ok) {
    const value = (await response.json().catch(() => ({}))) as { error?: string };
    throw new Error(value.error || `請求失敗（${response.status}）`);
  }
  if (response.status === 204) return undefined as T;
  return (await response.json()) as T;
}

async function loadItemImageUrl(manifestId: string, itemId: string, kind: "image" | "thumbnail", signal?: AbortSignal): Promise<string> {
  const token = await sessionToken();
  const base = await getApiBase();
  const response = await fetch(
    `${base}/api/manifests/${encodeURIComponent(manifestId)}/items/${encodeURIComponent(itemId)}/${kind}`,
    { headers: { "X-Annotation-Token": token }, signal },
  );
  if (!response.ok) throw new Error("無法讀取圖片");
  return URL.createObjectURL(await response.blob());
}

export const loadImageUrl = (manifestId: string, itemId: string) =>
  loadItemImageUrl(manifestId, itemId, "image");

export const loadThumbnailUrl = (manifestId: string, itemId: string, signal: AbortSignal) =>
  loadItemImageUrl(manifestId, itemId, "thumbnail", signal);

export const api = {
  directoryPickerAvailable: async () => (await localSession()).capabilities?.pick_directory === true,
  pickLocalDirectory: (purpose: DirectoryPurpose, defaultPath?: string) => request<{ path: string | null }>(
    "/api/pick-directory", { method: "POST", body: JSON.stringify({ purpose, default_path: defaultPath }) },
  ),
  videoPickerAvailable: async () => (await localSession()).capabilities?.pick_video === true,
  pickLocalVideo: () => request<{ path: string | null }>("/api/pick-video", { method: "POST" }),
  pickLocalFile: async (purpose: LocalFilePurpose, defaultPath?: string) => (await request<{ path: string | null }>(
    "/api/pick-file", { method: "POST", body: JSON.stringify({ purpose, default_path: defaultPath }) },
  )).path,
  manifests: () => request<{ manifests: Manifest[] }>("/api/manifests"),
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
  detail: (manifestId: string, itemId: string) =>
    request<{ item: Item; annotation: Annotation }>(
      `/api/manifests/${encodeURIComponent(manifestId)}/items/${encodeURIComponent(itemId)}`,
    ),
  saveAnnotation: (manifestId: string, itemId: string, annotation: Annotation) =>
    request<{ saved: boolean; shape_count: number } & Partial<Pick<Item, "review_status" | "review_negative" | "review_comment" | "reviewer" | "reviewed_at">>>(
      `/api/manifests/${encodeURIComponent(manifestId)}/items/${encodeURIComponent(itemId)}/annotation`,
      { method: "PUT", body: JSON.stringify(annotation) },
    ),
  saveClassification: (manifestId: string, itemId: string, label: string) =>
    request(`/api/manifests/${encodeURIComponent(manifestId)}/items/${encodeURIComponent(itemId)}/classification`, {
      method: "PUT",
      body: JSON.stringify({ label }),
    }),
  review: (manifestId: string, itemId: string, status: string, comment = "", negative = false) =>
    request<{ status: Item["review_status"]; comment: string; review_negative?: boolean; reviewer?: string; timestamp?: string }>(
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
  demoModelPreview: (manifestId: string, itemId: string) =>
    request<ModelPreview>(`/api/manifests/${encodeURIComponent(manifestId)}/prelabel/demo`, {
      method: "POST",
      body: JSON.stringify({ item_id: itemId }),
    }),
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
