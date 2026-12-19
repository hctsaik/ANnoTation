import { useEffect, useId, useRef, useState } from "react";
import { api, type DirectoryPurpose } from "./api";
import { pickDirectory, supportsNativeFolderPicker, type DirectorySelection } from "./host";
import "./directory-path-field.css";

export function useDirectoryPicker() {
  const native = supportsNativeFolderPicker();
  const [serviceAvailable, setServiceAvailable] = useState(false);
  const [pending, setPending] = useState(false);
  const inFlight = useRef(false);

  useEffect(() => {
    if (native) return;
    let current = true;
    api.directoryPickerAvailable().then((available) => {
      if (current) setServiceAvailable(available);
    }).catch(() => {
      if (current) setServiceAvailable(false);
    });
    return () => { current = false; };
  }, [native]);

  async function pick(purpose: DirectoryPurpose, currentPath?: string) {
    if (inFlight.current || !(native || serviceAvailable)) return null;
    inFlight.current = true;
    setPending(true);
    try {
      if (native) return await pickDirectory(currentPath);
      return (await api.pickLocalDirectory(purpose, currentPath || undefined)).path;
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  }

  return { available: native || serviceAvailable, pending, pick };
}

export function directoryName(value: DirectorySelection): string {
  return typeof value === "string" ? value : value.displayName;
}

export function directoryDefaultPath(value: DirectorySelection): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

export function directoryParams(value: DirectorySelection, pathKey: string, grantKey: string): Record<string, string> {
  return typeof value === "string" ? { [pathKey]: value.trim() } : { [grantKey]: value.grantId };
}

type DirectoryPathFieldProps = {
  value: DirectorySelection;
  onChange: (value: string) => void;
  placeholder: string;
  required?: boolean;
  readOnly?: boolean;
  picker?: { label: string; onClick: () => void; disabled: boolean; pending: boolean };
};

export function DirectoryPathField({ value, onChange, placeholder, required, readOnly, picker }: DirectoryPathFieldProps) {
  const id = useId();
  const locked = readOnly || typeof value !== "string";
  return <div className="directory-path-field">
    <div className="directory-path-heading">
      <label htmlFor={id}>資料夾路徑</label>
      {picker && <button className="secondary-button" type="button" onClick={picker.onClick}
        disabled={picker.disabled || picker.pending} aria-busy={picker.pending}>
        {picker.pending ? "等待選擇資料夾…" : picker.label}
      </button>}
    </div>
    <input id={id} value={directoryName(value)} onChange={locked ? undefined : (event) => onChange(event.target.value)} readOnly={locked}
      placeholder={picker && !locked ? "選擇資料夾後自動填入，也可輸入路徑" : placeholder} required={required && !locked} />
  </div>;
}
