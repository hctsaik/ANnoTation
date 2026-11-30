import type { Item, Shape } from "./types";

export const MODEL_BATCH_SIZE = 100;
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
};

export type PreviewItem = {
  item_id: string;
  name: string;
  status: "ready" | "empty" | "skipped" | "error";
  predictions: Shape[];
  classification?: { label: string; score: number };
  previous_classification?: string;
  message?: string;
};

export type ModelPreview = {
  preview_id: string;
  model_name: string;
  labels: string[];
  task?: ModelTask;
  items: PreviewItem[];
  demo?: boolean;
};

export type ModelApplyRequest = {
  preview_id: string;
  label_map: Record<string, string | null>;
  item_ids: string[];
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
