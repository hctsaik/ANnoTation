import { useSyncExternalStore } from "react";
import { request } from "./api";

const endpoint = "/api/preferences/workbench";
const globalKeys = new Set([
  "annotation-panel-queue", "annotation-panel-inspector", "annotation-workbench-layout",
  "annotation-save-auto-advance", "annotation-classification-auto-advance", "annotation-review-auto-advance",
  "annotation-export-options", "annotation-workbench-shortcuts", "annotation-workbench-tools",
  "annotation-external-tool-autoscan", "annotation-review-gallery", "annotation-canvas-display",
  "annotation-custom-image-extensions", "annotation-disabled-custom-image-extensions",
  "annotation-model-options", "annotation-imported-models",
]);
const scopedKey = /^annotation-(?:(?:queue-v1|filters-v1):[A-Za-z0-9_-]{1,128}|studio:[A-Za-z0-9_-]{1,128}:(?:order|recent|enhancement|pipelines))$/;
const values = new Map<string, string>();
const pending = new Map<string, string | null>();
const listeners = new Set<() => void>();
let ready = false;
let writing = false;
let problem = "";
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
const notify = () => listeners.forEach(listener => listener());

export async function loadPreferences() {
  try {
    const loaded = await request<Record<string, string>>(endpoint);
    for (const [k, v] of Object.entries(loaded)) if (typeof v === "string") values.set(k, v);
    ready = true;
  } catch {
    problem = "未能讀取工作台偏好，本次調整可能無法在重開後保留。";
    notify();
  }
}

// Coalesce slider changes during a write. Never send the entire cached state:
// another window may have changed an unrelated preference since startup.
async function flush() {
  if (writing || !pending.size) return;
  writing = true;
  notify();
  try {
    while (pending.size) {
      const entries = [...pending].slice(0, 128);
      const body = JSON.stringify(Object.fromEntries(entries));
      const result = await request<{ saved: boolean }>(endpoint, {
        method: "POST", body, keepalive: new Blob([body]).size <= 60000,
      });
      if (!result.saved) throw new Error("本機服務未確認儲存。");
      for (const [k, v] of entries) if (pending.get(k) === v) pending.delete(k);
    }
    problem = "";
  } catch (reason) {
    problem = "無法記住工作台設定。" + (reason instanceof Error ? reason.message : "");
  } finally {
    writing = false;
    notify();
  }
}

function managed(key: string) {
  return ready && (globalKeys.has(key) || scopedKey.test(key));
}

function update(key: string, value: string | null) {
  // Review confirmations, autosave and credential-bearing values are deliberately
  // kept out of this preference store.
  if (!managed(key)) {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
    notify();
    return;
  }
  if ((values.get(key) ?? null) === value) return;
  if (value !== null && value.length > 48000) throw new Error("設定內容過大。");
  if (value === null) values.delete(key);
  else values.set(key, value);
  pending.set(key, value);
  void flush();
  notify();
}

export const preferences = {
  getItem: (key: string) => {
    if (managed(key)) return values.get(key) ?? null;
    try { return localStorage.getItem(key); } catch { return null; }
  },
  setItem: (key: string, value: string) => update(key, value),
  removeItem: (key: string) => update(key, null),
  retry: flush,
  get canRetry() { return ready && pending.size > 0; },
  get available() { return ready; },
  dismiss: () => { problem = ""; notify(); },
};

export const usePreferenceSaving = () => useSyncExternalStore(subscribe, () => writing);
export const usePreferenceProblem = () => useSyncExternalStore(subscribe, () => problem);
export const usePreference = (key: string) => useSyncExternalStore(subscribe, () => preferences.getItem(key));
