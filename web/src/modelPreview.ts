import type { Item, Shape } from "./types";

export const MODEL_BATCH_SIZE = 100;

export type QueueModelPreviewRequest = { scope: "single" | "page"; itemIds: string[] };
export type ModelTask = "detection" | "classification";

export type ModelSetup = {
  provider: "yolo" | "classifier" | "python" | "extension";
  extension_id?:string;
  digest?:string;
  permit_id?:string;
  params?:Record<string,number|string|boolean>;
  task?: ModelTask;
  model_path?: string;
  model_name?: string;
  script_path?: string;
  python_path?: string;
};

export type ModelPreviewRequest = ModelSetup & {
  pipeline_target?:{target:import("./modelPrefetch").PreviewTarget;model_digest:string};
  prefetch?:{target:import("./modelPrefetch").PreviewTarget;model_digest:string};
  inference_recipe?:Pick<import("./api").SavedRecipe,"recipe_id"|"version"|"recipe_digest">;
  permits?: Record<string,string>;
  roi?: import("./StudioControls").Region;
  trust_local_script?: boolean;
  confidence: number;
  iou?: number;
  candidate_floor?: number;
  continuation_id?: string;
  item_ids: string[];
  existing: "skip" | "append" | "replace";
  include_approved?: boolean;
};

export type PredictionSummary = {
  run_id:string; created_at:string; model_id:string; task:ModelTask; item_count:number;
};
export type PredictionRun = Omit<PredictionSummary, "item_count"> & {
  manifest_id:string; item_id:string; image_revision:string; provider:string;
  model_digest:string; recipe_digest:string|null; options_digest:string; iou:number|null;
  candidate_floor:number|null; coverage:"complete"|"partial"|"unknown";
  status:"ready"|"empty"|"skipped"|"error";
  label_map:Record<string,string|null>;
  candidates:Array<{candidate_id:string; label:string; score:number; shape_type?:string; points?:number[][]}>;
};

export type PreviewItem = {
  heatmap?:boolean;
  candidate_floor?:number|null;
  coverage?:PredictionRun["coverage"];
  run_status?:PredictionRun["status"];
  history_error?:string;
  item_id: string;
  name: string;
  status: "ready" | "empty" | "skipped" | "error";
  predictions: Shape[];
  classification?: { label: string; score: number; candidate_id?: string };
  previous_classification?: string;
  overwrites_approved?: boolean;
  message?: string;
};

export type ModelPreview = {
  recipe_digest?:string|null;
  run_id?:string;
  continuation_id?:string;
  preview_id: string;
  model_name: string;
  labels: string[];
  task?: ModelTask;
  existing?: ModelPreviewRequest["existing"];
  items: PreviewItem[];
  demo?: boolean;
};

export type ModelApplyRequest = {
  preview_id: string;
  label_map: Record<string, string | null>;
  item_ids: string[];
  selected_candidate_ids?: Record<string,string[]>;
  prediction_indices?: Record<string, number[]>;
  confirm_replacement?: boolean;
  confirm_approved_replacement?: boolean;
};

export type ModelApplyResult = {
  applied: number;
  skipped: number;
  errors: number;
  detected: number;
  items: Array<Pick<Item, "item_id" | "name"> & { status: "applied" | "skipped" | "error"; message?: string }>;
};

export type SuggestionReview = {
  active?:string;
  decisions:Record<string,Decision>;
  select:(id:string)=>void;
};
export type ModelOverlay = { automatic?:boolean; heatmap?:string; review?:SuggestionReview; manifestId: string; itemId: string; shapes: Shape[]; demo?: boolean };

export function proposedLabels(item: PreviewItem): string[] {
  return item.classification ? [item.classification.label] : item.predictions.map((prediction) => prediction.label);
}

export function mergeModelLabelMapping(sources: readonly string[], previous: ReadonlyMap<string, string | null>, configured: readonly string[]) {
  const next = new Map(previous);
  for (const label of sources) {
    const prior = previous.get(label);
    if (prior === null || (prior && (!configured.length || configured.includes(prior)))) continue;
    if (!configured.length || configured.includes(label)) next.set(label, label);
    else next.delete(label);
  }
  return next;
}

export function modelRowCanApply(preview: ModelPreview, item: PreviewItem, mapping: ReadonlyMap<string, string | null>) {
  return item.status === "ready" && (
    (preview.existing === "replace" && preview.task === "detection" && !item.predictions.length) ||
    proposedLabels(item).some((label) => typeof mapping.get(label) === "string")
  );
}

export function modelApplyRequest(preview: ModelPreview, items: readonly PreviewItem[], mapping: ReadonlyMap<string, string | null>): ModelApplyRequest {
  const includesApproved = items.some((item) => item.overwrites_approved);
  return {
    preview_id: preview.preview_id,
    item_ids: items.map((item) => item.item_id),
    ...(includesApproved || (preview.existing === "replace" && preview.task === "detection") ? { confirm_replacement: true } : {}),
    ...(includesApproved ? { confirm_approved_replacement: true } : {}),
    label_map: Object.fromEntries(preview.labels.filter((label) => mapping.has(label)).map((label) => [label, mapping.get(label) ?? null])),
  };
}

export type Decision = "pending" | "accept" | "reject";
export type Decisions = { preview?:string; rows?:Record<string,Record<string, Decision>> };

export function suggestions(item:PreviewItem) {
  return item.classification ? [item.classification] : item.predictions;
}

export function decideCandidates(current:Decisions, preview:ModelPreview, item:PreviewItem,
                                 decision:Decision, id?:string):Decisions {
  const row=preview.items.find(r=>r.item_id===item.item_id);
  if (!row || row.status!=="ready" || preview.demo) return current;
  const rows=current.preview===preview.preview_id ? current.rows : undefined;
  const next={...rows?.[row.item_id]};
  for (const c of suggestions(row)) {
    const key=c.candidate_id;
    if (typeof key==="string" && (!id || key===id)) next[key]=decision;
  }
  return {preview:preview.preview_id,rows:{...rows,[row.item_id]:next}};
}

export function candidateRequest(preview:ModelPreview, decisions:Decisions,
                                 mapping:ReadonlyMap<string,string|null>):ModelApplyRequest|null {
  if (preview.demo || preview.preview_id!==decisions.preview) return null;
  const selected:Record<string,string[]>={};
  const items:PreviewItem[]=[];
  for(const item of preview.items) {
    if(item.status!=="ready") continue;
    const ids:string[]=[];
    for(const c of suggestions(item)) {
      const key=c.candidate_id;
      if(typeof key!=="string" || decisions.rows?.[item.item_id]?.[key]!=="accept") continue;
      if (!mapping.has(c.label)) return null;
      if (mapping.get(c.label)) ids.push(key);
    }
    if (ids.length) {
      selected[item.item_id]=ids;
      items.push(item);
    }
  }
  return items.length ? {...modelApplyRequest(preview,items,mapping), selected_candidate_ids:selected} : null;
}
