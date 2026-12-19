import type { ModelSetup, ModelTask } from "./modelPreview";

const STORAGE_KEY = "annotation.recent-models.v1";
const MAX_MODELS = 8;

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
    const data: unknown = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "[]");
    if (!Array.isArray(data)) return [];
    return data.filter(isRecentModel).slice(0, MAX_MODELS)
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
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(recent));
  } catch {
    // Private browsing can disable app preferences. The current session still works.
  }
  return recent;
}
