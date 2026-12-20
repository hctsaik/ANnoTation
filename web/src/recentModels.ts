import type { ModelSetup, ModelTask } from "./modelPreview";
import { preferences } from "./preferences";

const MAX_MODELS = 8;
const IMPORTED_KEY = "annotation-imported-models";
let sessionModels: RecentModel[] | undefined;

type Options = { provider: ModelSetup["provider"]; task: ModelTask; confidence: number; floor: number | null; iou: number | null };

export function readModelOptions(): Options {
  const defaults: Options = { provider: "yolo", task: "detection", confidence: 0.25, floor: null, iou: null };
  if (!preferences.available) return defaults;
  try {
    const value = JSON.parse(preferences.getItem("annotation-model-options") ?? "null");
    const unit = (v: unknown) => typeof v === "number" && v >= 0 && v <= 1;
    if (!value || !["yolo", "classifier", "python", "extension"].includes(value.provider) ||
        !["detection", "classification"].includes(value.task) || !unit(value.confidence) ||
        !(value.floor === null || (unit(value.floor) && value.floor <= value.confidence)) ||
        !(value.iou === null || unit(value.iou))) return defaults;
    return value;
  } catch { return defaults; }
}

export function rememberModelOptions({ provider, task, confidence, floor, iou }: Options) {
  if (preferences.available) {
    preferences.setItem("annotation-model-options", JSON.stringify({ provider, task, confidence, floor, iou }));
  }
}

export type RecentModel = {
  provider: ModelSetup["provider"];
  task?: ModelTask;
  source: string;
  name: string;
  pythonPath: string;
  confidence: number;
  floor?: number;
  iou?: number;
};

export function recentModelKey(model: RecentModel) {
  return JSON.stringify([model.provider, model.task ?? "detection", model.source, model.pythonPath]);
}

function isRecentModel(value: unknown): value is RecentModel {
  if (!value || typeof value !== "object") return false;
  const model = value as Partial<RecentModel>;
  return (model.provider === "yolo" || model.provider === "classifier" || model.provider === "python") &&
    (model.task === undefined || model.task === "detection" || model.task === "classification") &&
    typeof model.source === "string" && model.source.length > 0 && model.source.length <= 4096 &&
    typeof model.name === "string" && model.name.length <= 255 &&
    typeof model.pythonPath === "string" && model.pythonPath.length <= 4096 &&
    (model.iou === undefined || (typeof model.iou === "number" && model.iou >= 0 && model.iou <= 1)) &&
    (model.floor === undefined || (typeof model.floor === "number" && model.floor >= 0 && model.floor <= (model.confidence ?? 0))) &&
    typeof model.confidence === "number" && model.confidence >= 0 && model.confidence <= 1;
}

export function readRecentModels(): RecentModel[] {
  try {
    if (sessionModels) return sessionModels;
    if (!preferences.available) return [];
    const data: unknown = JSON.parse(preferences.getItem(IMPORTED_KEY) ?? "[]");
    if (!Array.isArray(data)) return [];
    const models = data.map(entry => ({ ...entry, pythonPath: "" }));
    return models.filter(isRecentModel).slice(0, MAX_MODELS)
      .map(({ provider, task, source, name, pythonPath, confidence, floor, iou }) => ({ provider, task, source, name, pythonPath, confidence, floor, iou }));
  } catch {
    return [];
  }
}

export function rememberModel(model: RecentModel) {
  return saveRecentModels([model, ...readRecentModels().filter((entry) => recentModelKey(entry) !== recentModelKey(model))]);
}

export function forgetModel(key: string) {
  return saveRecentModels(readRecentModels().filter((entry) => recentModelKey(entry) !== key));
}

function saveRecentModels(models: RecentModel[]) {
  const recent = models.slice(0, MAX_MODELS);
  sessionModels = recent;
  if (preferences.available) {
    // Only app-owned content references survive a new service session. File
    // picker results, Python scripts and interpreter paths remain in memory.
    const imported = recent.filter(model =>
      (model.provider === "yolo" || model.provider === "classifier") &&
      /^local-model:[a-f0-9]{64}\.(?:pt|pth|onnx|engine)$/.test(model.source) &&
      /^[^\\/\x00-\x1f]{1,255}$/.test(model.name))
      .map(({ provider, task, source, name, confidence, floor, iou }) => ({ provider, task, source, name, confidence, floor, iou }));
    preferences.setItem(IMPORTED_KEY, JSON.stringify(imported));
  }
  return recent;
}
