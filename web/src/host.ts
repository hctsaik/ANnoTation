const configuredApiBase = (import.meta.env.VITE_API_BASE as string | undefined)?.replace(/\/$/, "");
let desktopApiBase: Promise<string> | undefined;

export function isDesktopHost(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export function isNativeAppHost(): boolean {
  if (typeof window === "undefined") return false;
  const hostWindow = window as Window & {
    NATIVEAPP_LOCAL_API?: string;
    cimHost?: { chooseFile?: unknown };
  };
  return hostWindow.NATIVEAPP_LOCAL_API === "" && typeof hostWindow.cimHost?.chooseFile === "function";
}

export function returnToLv(handoffId: string, manifestId: string): Promise<void> {
  const parent = window.parent;
  if (parent === window || !isNativeAppHost()) throw new Error("請從 NativeApp 的 LV 開啟這批影像。");
  const origin = document.referrer ? new URL(document.referrer).origin : "null";
  const localHost = origin === "null" || origin === "file://";
  const requestId = crypto.randomUUID();
  return new Promise((resolve, reject) => {
    function cleanup() {
      window.clearTimeout(timeout);
      window.removeEventListener("message", receive);
    }
    function receive(event: MessageEvent) {
      const reply = event.data;
      if (event.source !== parent || (localHost ? !["null", "file://"].includes(event.origin) : event.origin !== origin)
        || reply?.type !== "NATIVEAPP_LABELING_RETURN_RESULT"
        || reply.requestId !== requestId || reply.handoffId !== handoffId) return;
      cleanup();
      if (reply.ok === true) resolve();
      else reject(new Error(typeof reply.error === "string" ? reply.error : "LV 未能讀回這批標註。"));
    }
    const timeout = window.setTimeout(() => {
      cleanup();
      reject(new Error("LV 尚未確認讀回。請確認原來的 LV 頁籤仍開著，再按一次返回。"));
    }, 60000);
    window.addEventListener("message", receive);
    parent.postMessage({ type: "NATIVEAPP_LABELING_RETURN", handoffId, manifestId, requestId },
      localHost ? "*" : origin);
  });
}

export function supportsNativeFolderPicker(): boolean {
  return isDesktopHost() || isNativeAppHost();
}

export async function getApiBase(): Promise<string> {
  if (isNativeAppHost()) return "";
  if (configuredApiBase) return configuredApiBase;
  if (!isDesktopHost()) return "";

  desktopApiBase ??= import("@tauri-apps/api/core")
    .then(({ invoke }) => invoke<string>("get_api_base"))
    .catch((error: unknown) => {
      desktopApiBase = undefined;
      throw error;
    });
  return desktopApiBase;
}

export type DirectorySelection = string | { grantId: string; displayName: string };

export async function pickDirectory(defaultPath?: string): Promise<DirectorySelection | null> {
  if (isNativeAppHost()) {
    const hostWindow = window as unknown as Window & {
      cimHost: { chooseFile(options: { properties: string[] }): Promise<{
        canceled?: boolean; paths?: string[]; path?: string; grant_id?: string; display_name?: string;
      }> };
    };
    const result = await hostWindow.cimHost.chooseFile({ properties: ["openDirectory"] });
    if (result.canceled) return null;
    if (typeof result.grant_id === "string" && result.grant_id) {
      return { grantId: result.grant_id, displayName: result.display_name || "已授權的資料夾" };
    }
    return result.paths?.[0] ?? result.path ?? null;
  }
  if (!isDesktopHost()) return null;
  const { open } = await import("@tauri-apps/plugin-dialog");
  const value = await open({ directory: true, multiple: false, defaultPath });
  return typeof value === "string" ? value : null;
}

export async function pickModelFile(defaultPath?: string, classifier = false): Promise<string | null> {
  const filters = classifier ? [{ name: "PyTorch classifier", extensions: ["pt", "pth"] }]
    : [{ name: "YOLO models", extensions: ["pt", "onnx", "engine"] }];
  if (!isDesktopHost()) return null;
  const { open } = await import("@tauri-apps/plugin-dialog");
  const value = await open({
    directory: false,
    multiple: false,
    defaultPath,
    filters,
  });
  return typeof value === "string" ? value : null;
}

export async function pickPythonScript(defaultPath?: string): Promise<string | null> {
  const filters = [{ name: "Python script", extensions: ["py"] }];
  if (!isDesktopHost()) return null;
  const { open } = await import("@tauri-apps/plugin-dialog");
  const value = await open({
    multiple: false,
    defaultPath,
    filters,
  });
  return typeof value === "string" ? value : null;
}

export async function pickVideoFile(defaultPath?: string): Promise<string | null> {
  const filters = [{ name: "本機影片", extensions: ["mp4", "avi", "mov", "mkv", "m4v", "webm", "mpg", "mpeg"] }];
  if (!isDesktopHost()) return null;
  const { open } = await import("@tauri-apps/plugin-dialog");
  const value = await open({ multiple: false, defaultPath, filters });
  return typeof value === "string" ? value : null;
}

export async function pickPythonInterpreter(defaultPath?: string): Promise<string | null> {
  if (!isDesktopHost()) return null;
  const { open } = await import("@tauri-apps/plugin-dialog");
  const value = await open({ multiple: false, defaultPath });
  return typeof value === "string" ? value : null;
}

export async function pickExecutable(defaultPath?: string): Promise<string | null> {
  if (!isDesktopHost()) return null;
  const { open } = await import("@tauri-apps/plugin-dialog");
  const value = await open({
    directory: false,
    multiple: false,
    defaultPath,
  });
  return typeof value === "string" ? value : null;
}
