import { preferences } from "./preferences";
import { useEffect, useRef, useState } from "react";
import { request } from "./api";
import "./external-tool-controls.css";

type Props = {
  manifestId: string;
  tool: string;
  executable: string;
  onToolChange: (value: string) => void;
  onExecutableChange: (value: string) => void;
  onChooseExecutable?: () => void;
  onRefresh: () => void | Promise<void>;
  disabled?: boolean;
  sessionRevision?: number;
};

type ExternalSession = {
  active: boolean;
  has_session: boolean;
  enhanced: boolean;
  image_count: number;
  synced: number;
  conflicts: number;
  errors: number;
  working_folder: string;
};

const TOOL_NAMES = { "x-anylabeling": "X-AnyLabeling", labelme: "LabelMe", isat: "ISAT-SAM" };
const SETTINGS_KEY = "annotation-external-tool-autoscan";
const MIN_SCAN_SECONDS = 5;
const MAX_SCAN_SECONDS = 300;
type SessionAction = "start" | "browse" | "sync" | "stop";

function validScanInterval(seconds: number) {
  return Number.isInteger(seconds) && seconds >= MIN_SCAN_SECONDS && seconds <= MAX_SCAN_SECONDS;
}

function loadScanSettings() {
  try {
    const value = JSON.parse(preferences.getItem(SETTINGS_KEY) ?? "{}");
    return { enabled: value.enabled !== false, seconds: validScanInterval(value.seconds) ? Number(value.seconds) : 10 };
  } catch {
    return { enabled: true, seconds: 10 };
  }
}

export function ExternalToolControls({
  manifestId, tool, executable, onToolChange, onExecutableChange, onChooseExecutable, onRefresh, disabled = false, sessionRevision = 0,
}: Props) {
  const [paths, setPaths] = useState<Record<string, string>>({});
  const [session, setSession] = useState<ExternalSession | null>(null);
  const [enhanced, setEnhanced] = useState(false);
  const [scanSettings, setScanSettings] = useState(loadScanSettings);
  const [scanIntervalInput, setScanIntervalInput] = useState(() => String(scanSettings.seconds));
  const [loadingSession, setLoadingSession] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const pending = useRef(false);
  const refresh = useRef(onRefresh);
  const previousTool = useRef(tool);
  const selection = useRef({ tool, executable, onExecutableChange });
  refresh.current = onRefresh;
  selection.current = { tool, executable, onExecutableChange };
  const sessionUrl = `/api/manifests/${encodeURIComponent(manifestId)}/external-tool-session`;

  useEffect(() => {
    let current = true;
    void (async () => {
      try {
        const { paths: saved = {} } = await request<{ paths: Record<string, string> }>("/api/external-tools");
        if (!current) return;
        setPaths(saved);
        const selected = selection.current;
        if (!selected.executable && saved[selected.tool]) selected.onExecutableChange(saved[selected.tool]);
      } catch (reason) {
        if (current) setError(reason instanceof Error ? reason.message : "無法載入工具設定。");
      }
    })();
    return () => { current = false; };
  }, []);

  useEffect(() => {
    if (previousTool.current === tool) return;
    previousTool.current = tool;
    onExecutableChange(paths[tool] ?? "");
  }, [tool, paths, onExecutableChange]);

  useEffect(() => {
    let current = true;
    setLoadingSession(true);
    setSession(null);
    void (async () => {
      try {
        const stored = await request<ExternalSession>(sessionUrl);
        if (current) setSession(stored);
      } catch (reason) {
        if (current) setError(reason instanceof Error ? reason.message : "無法載入外部標注工作。");
      } finally {
        if (current) setLoadingSession(false);
      }
    })();
    return () => { current = false; };
  }, [sessionUrl, sessionRevision]);

  function changeScanSettings(next: typeof scanSettings) {
    setScanSettings(next);
    try {
      preferences.setItem(SETTINGS_KEY, JSON.stringify(next));
    } catch {
      setNotice("這個工作階段會套用設定。瀏覽器無法保存掃描偏好。");
    }
  }

  function showSessionResult(result: ExternalSession, action: SessionAction, automatic = false) {
    setSession(result);
    if (result.conflicts || result.errors) {
      setError(`已同步 ${result.synced} 張，${result.conflicts} 張有衝突，${result.errors} 張無法讀取或寫回。請在工作副本檢查。`);
    } else if (!automatic || result.synced) {
      setError("");
      setNotice(action === "start" || action === "browse" ? (result.active ? `已開啟 X-AnyLabeling · ${result.image_count} 張` : "工作副本已準備。請檢查 X-AnyLabeling 視窗狀態。")
        : action === "stop" ? `已結束資料夾標注 · 同步 ${result.synced} 張`
        : `已同步 ${result.synced} 張影像的標注。`);
    }
  }

  const scan = useRef<() => Promise<void>>(async () => {});
  scan.current = async () => {
    if (pending.current || disabled || loadingSession) return;
    pending.current = true;
    try {
      if (session?.has_session) {
        const result = await request<ExternalSession>(sessionUrl, { method: "POST", body: JSON.stringify({ action: "sync" }) });
        showSessionResult(result, "sync", true);
      }
      await refresh.current();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "自動掃描失敗。");
    } finally {
      pending.current = false;
    }
  };

  useEffect(() => {
    if (!scanSettings.enabled) return;
    const tick = () => { if (document.visibilityState !== "hidden") void scan.current(); };
    const timer = window.setInterval(tick, scanSettings.seconds * 1000);
    window.addEventListener("focus", tick);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", tick);
    };
  }, [scanSettings.enabled, scanSettings.seconds]);

  async function savePath() {
    if (pending.current || disabled) return;
    pending.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const { paths: saved } = await request<{ paths: Record<string, string> }>("/api/external-tools", {
        method: "PUT", body: JSON.stringify({ tool, executable }),
      });
      setPaths(saved);
      onExecutableChange(saved[tool] ?? "");
      setNotice(executable.trim() ? "已儲存工具路徑。" : "已恢復自動偵測工具。");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "無法儲存工具設定。");
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  async function runSession(action: SessionAction) {
    if (pending.current || disabled) return;
    pending.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const result = await request<ExternalSession>(sessionUrl, { method: "POST", body: JSON.stringify({ action, enhanced }) });
      showSessionResult(result, action);
      if (action === "sync" || action === "stop") await refresh.current();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "無法更新外部標注工作。");
      if (action === "browse") {
        const status = await request<ExternalSession>(sessionUrl).catch(() => null);
        if (status) setSession(status);
      }
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  const controlsDisabled = disabled || busy;
  return <div className="external-tool-controls">
    <label className="field-label">外部標注工具
      <select value={tool} onChange={(event) => {
        const value = event.currentTarget.value;
        onToolChange(value);
        onExecutableChange(paths[value] ?? "");
        setNotice("");
        setError("");
      }} disabled={controlsDisabled}>
        {Object.entries(TOOL_NAMES).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </select>
    </label>
    <label className="field-label">工具執行檔（選填）
      <input value={executable} onChange={(event) => onExecutableChange(event.currentTarget.value)} disabled={controlsDisabled}
        placeholder="工具未加入 PATH 時指定" />
    </label>
    <div className="external-tool-actions">
      {onChooseExecutable && <button className="secondary-button" type="button" disabled={controlsDisabled} onClick={onChooseExecutable}>選擇工具執行檔…</button>}
      <button className="quiet-button" type="button" onClick={() => void savePath()}
        disabled={controlsDisabled || executable.trim() === (paths[tool] ?? "")}>儲存工具路徑</button>
    </div>
    <fieldset className="external-tool-group">
      <legend>外部變更</legend>
      <label className="checkbox-row"><input type="checkbox" checked={scanSettings.enabled}
        onChange={(event) => changeScanSettings({ ...scanSettings, enabled: event.currentTarget.checked })} />自動重新掃描標注</label>
      {scanSettings.enabled && <label className="field-label external-tool-interval">掃描間隔（秒）
        <input type="number" min={MIN_SCAN_SECONDS} max={MAX_SCAN_SECONDS} step={1} value={scanIntervalInput}
          onChange={(event) => {
            const input = event.currentTarget.value;
            setScanIntervalInput(input);
            const seconds = Number(input);
            if (validScanInterval(seconds)) changeScanSettings({ ...scanSettings, seconds });
          }}
          onBlur={() => setScanIntervalInput(String(scanSettings.seconds))} />
      </label>}
    </fieldset>
    {(tool === "x-anylabeling" || session?.has_session) && <fieldset className="external-tool-group">
      <legend>X-AnyLabeling 資料夾標注</legend>
      {loadingSession ? <p className="muted">正在讀取工作狀態…</p> : session?.has_session ? <>
        <p>{session.active ? "標注工具執行中" : "工作副本可同步"} · {session.image_count} 張{session.enhanced ? "強化圖" : "影像"}</p>
        {tool === "x-anylabeling" && <p className="muted">在工作台用 X-AnyLabeling 切換至目前影像的工作副本。</p>}
        <details className="external-tool-folder"><summary>工作副本位置</summary><code>{session.working_folder}</code></details>
        <div className="external-tool-actions">
          <button className="quiet-button" type="button" onClick={() => void runSession("browse")} disabled={controlsDisabled}>瀏覽整個工作資料夾</button>
          <button className="quiet-button" type="button" onClick={() => void runSession("sync")} disabled={controlsDisabled}>同步回原圖</button>
          <button className="secondary-button" type="button" onClick={() => void runSession("stop")} disabled={controlsDisabled}>{session.active ? "同步並結束" : "工具已關閉，同步並結束"}</button>
        </div>
      </> : <>
        <label className="checkbox-row"><input type="checkbox" checked={enhanced} disabled={controlsDisabled}
          onChange={(event) => setEnhanced(event.currentTarget.checked)} />使用對比與飽和度強化副本</label>
        <p className="muted">在工作副本標注。同步時更新原圖旁的標注檔。</p>
        <button className="secondary-button" type="button" onClick={() => void runSession("start")} disabled={controlsDisabled}>以 X-AnyLabeling 開啟整個資料集</button>
      </>}
    </fieldset>}
    {error ? <p className="external-tool-error" role="alert">{error}</p>
      : notice && <p role="status">{notice}</p>}
  </div>;
}
