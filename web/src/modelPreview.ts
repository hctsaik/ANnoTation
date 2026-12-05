import type { Item, Shape } from "./types";

export const MODEL_BATCH_SIZE = 100;

export type QueueModelPreviewRequest = { scope: "single" | "page"; itemIds: string[] };
export type ModelTask = "detection" | "classification";

export type ModelSetup = {
  provider: "yolo" | "classifier" | "python";
  task?: ModelTask;
  model_path?: string;
  model_name?: string;
  script_path?: string;
  python_path?: string;
};

export type ModelPreviewRequest = ModelSetup & {
  trust_local_script?: boolean;
  confidence: number;
  item_ids: string[];
  existing: "skip" | "append" | "replace";
  include_approved?: boolean;
};

export type PreviewItem = {
  item_id: string;
  name: string;
  status: "ready" | "empty" | "skipped" | "error";
  predictions: Shape[];
  classification?: { label: string; score: number };
  previous_classification?: string;
  overwrites_approved?: boolean;
  message?: string;
};

export type ModelPreview = {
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

export type ModelOverlay = { manifestId: string; itemId: string; shapes: Shape[]; demo?: boolean };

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
