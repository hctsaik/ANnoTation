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

export async function pickDirectory(defaultPath?: string): Promise<string | null> {
  if (isNativeAppHost()) {
    const hostWindow = window as unknown as Window & {
      cimHost: { chooseFile(options: { properties: string[] }): Promise<{ canceled?: boolean; paths?: string[]; path?: string }> };
    };
    const result = await hostWindow.cimHost.chooseFile({ properties: ["openDirectory"] });
    if (result.canceled) return null;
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
  if (isNativeAppHost()) return pickNativeAppFile(filters);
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
  if (isNativeAppHost()) return pickNativeAppFile(filters);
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
  if (isNativeAppHost()) return pickNativeAppFile(filters);
  if (!isDesktopHost()) return null;
  const { open } = await import("@tauri-apps/plugin-dialog");
  const value = await open({ multiple: false, defaultPath, filters });
  return typeof value === "string" ? value : null;
}

async function pickNativeAppFile(filters?: Array<{ name: string; extensions: string[] }>): Promise<string | null> {
  const hostWindow = window as unknown as Window & {
    cimHost: { chooseFile(options: { properties: string[]; filters?: typeof filters }): Promise<{ canceled?: boolean; paths?: string[]; path?: string }> };
  };
  const result = await hostWindow.cimHost.chooseFile({ properties: ["openFile"], ...(filters ? { filters } : {}) });
  return result.canceled ? null : result.paths?.[0] ?? result.path ?? null;
}

export async function pickPythonInterpreter(defaultPath?: string): Promise<string | null> {
  if (isNativeAppHost()) return pickNativeAppFile();
  if (!isDesktopHost()) return null;
  const { open } = await import("@tauri-apps/plugin-dialog");
  const value = await open({ multiple: false, defaultPath });
  return typeof value === "string" ? value : null;
}

export async function pickExecutable(defaultPath?: string): Promise<string | null> {
  if (isNativeAppHost()) return pickNativeAppFile();
  if (!isDesktopHost()) return null;
  const { open } = await import("@tauri-apps/plugin-dialog");
  const value = await open({
    directory: false,
    multiple: false,
    defaultPath,
  });
  return typeof value === "string" ? value : null;
}
