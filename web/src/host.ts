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
