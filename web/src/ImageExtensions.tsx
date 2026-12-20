import { preferences } from "./preferences";
import { useEffect, useState, type Dispatch, type SetStateAction } from "react";
import "./image-extensions.css";

const CUSTOM_EXTENSIONS_KEY = "annotation-custom-image-extensions";
const DISABLED_EXTENSIONS_KEY = "annotation-disabled-custom-image-extensions";
const MAX_EXTENSIONS = 32;

type Props = {
  defaults: string[];
  value: string[];
  onChange: Dispatch<SetStateAction<string[]>>;
};

function savedExtensions(defaults: string[]): string[] {
  try {
    const saved: unknown = JSON.parse(preferences.getItem(CUSTOM_EXTENSIONS_KEY) ?? "[]");
    if (!Array.isArray(saved)) return [];
    return [...new Set(saved.filter((entry): entry is string =>
      typeof entry === "string" && /^\.[a-z0-9]{1,16}$/.test(entry) && !defaults.includes(entry),
    ))].slice(0, MAX_EXTENSIONS - defaults.length);
  } catch {
    return [];
  }
}

export function ImageExtensions({ defaults, value, onChange }: Props) {
  const [custom, setCustom] = useState(() => savedExtensions(defaults));
  const [input, setInput] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    const saved = savedExtensions(defaults);
    let disabled: unknown = [];
    try {
      disabled = JSON.parse(preferences.getItem(DISABLED_EXTENSIONS_KEY) ?? "[]");
    } catch {
      disabled = [];
    }
    const excluded = Array.isArray(disabled) ? disabled : [];
    onChange((selected) => [...new Set([...selected, ...saved].filter(extension => !excluded.includes(extension)))]);
  }, [defaults, onChange]);

  function toggle(extension: string, checked: boolean) {
    onChange((selected) => checked
      ? [...new Set([...selected, extension])]
      : selected.filter((entry) => entry !== extension));
    try {
      const stored: unknown = JSON.parse(preferences.getItem(DISABLED_EXTENSIONS_KEY) ?? "[]");
      const disabled = Array.isArray(stored) ? stored.filter((entry): entry is string =>
        defaults.includes(entry) || custom.includes(entry)) : [];
      preferences.setItem(DISABLED_EXTENSIONS_KEY, JSON.stringify(checked
        ? disabled.filter((entry) => entry !== extension)
        : [...new Set([...disabled, extension])]));
    } catch {
      // Selection remains effective for this session.
    }
  }

  function remember(extensions: string[]) {
    setCustom(extensions);
    try {
      preferences.setItem(CUSTOM_EXTENSIONS_KEY, JSON.stringify(extensions));
    } catch {
      // The formats remain available during this session.
    }
  }

  function add() {
    const extension = input.trim().toLowerCase().replace(/^\.?/, ".");
    if (!/^\.[a-z0-9]{1,16}$/.test(extension)) {
      setError("請輸入 1 至 16 個英文字母或數字的副檔名，例如 .gif。");
      return;
    }
    if (defaults.includes(extension) || custom.includes(extension)) {
      setError("這個副檔名已在清單中。");
      return;
    }
    if (defaults.length + custom.length >= MAX_EXTENSIONS) {
      setError(`最多可設定 ${MAX_EXTENSIONS} 種副檔名。`);
      return;
    }
    remember([...custom, extension]);
    toggle(extension, true);
    setInput("");
    setError("");
  }

  function remove(extension: string) {
    remember(custom.filter((entry) => entry !== extension));
    toggle(extension, false);
    setError("");
  }

  return <details className="local-source-formats">
    <summary>掃描格式 · 已選 {value.length} 種</summary>
    <fieldset>
      <legend className="visually-hidden">允許的圖片副檔名</legend>
      {[...defaults, ...custom].map((extension) => <span className="image-extension-option" key={extension}>
        <label className="checkbox-row">
          <input type="checkbox" checked={value.includes(extension)}
            onChange={(event) => toggle(extension, event.target.checked)} />
          {extension.toUpperCase()}
        </label>
        {custom.includes(extension) && <button type="button" className="text-action image-extension-remove"
          aria-label={`移除 ${extension} 格式`} onClick={() => remove(extension)}>×</button>}
      </span>)}
    </fieldset>
    <div className="image-extension-add">
      <label htmlFor="custom-image-extension">新增副檔名</label>
      <div>
        <input id="custom-image-extension" value={input} placeholder=".gif"
          autoCapitalize="none" spellCheck={false} maxLength={17}
          onChange={(event) => { setInput(event.target.value); setError(""); }}
          onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); add(); } }} />
        <button type="button" className="quiet-button" onClick={add}>新增</button>
      </div>
      <small>可新增本機支援讀取的影像副檔名。</small>
      {error && <span role="alert">{error}</span>}
    </div>
  </details>;
}
