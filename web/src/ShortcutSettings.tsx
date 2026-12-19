import { useId, useState } from "react";
import {
  defaultShortcuts, saveShortcutBindings, shortcutConflict, shortcutTools,
  type ShortcutBindings, type ShortcutTool,
} from "./workbenchCommands";

type Props = {
  bindings: ShortcutBindings;
  onChange: (next: ShortcutBindings) => void;
};

export function ShortcutSettings({ bindings, onChange }: Props) {
  const messageId = useId();
  const [tool, setTool] = useState<ShortcutTool>("draw");
  const [key, setKey] = useState("");
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const problem = error || (key && shortcutConflict(bindings, tool, key));
  const tools = Object.keys(shortcutTools) as ShortcutTool[];
  const assigned = tools.filter((id) => bindings[id]);

  function commit(next: ShortcutBindings, confirmation: string) {
    try {
      saveShortcutBindings(next);
    } catch {
      setError("無法儲存快捷鍵，請檢查本機儲存空間或權限。");
      return;
    }
    onChange(next);
    setKey("");
    setError("");
    setMessage(confirmation);
  }

  return <details className="shortcut-settings">
    <summary>自訂快捷鍵{assigned.length > 0 && <span>{assigned.length}</span>}</summary>
    <p>新增字母快捷鍵，保留預設鍵。</p>
    <form onSubmit={(event) => {
      event.preventDefault();
      if (problem || !key) return;
      commit({ ...bindings, [tool]: key.toLowerCase() }, `已將 ${key.toUpperCase()} 綁定至${shortcutTools[tool]}。`);
    }}>
      <label className="field-label">指定工具
        <select value={tool} onChange={(event) => {
          setTool(event.target.value as ShortcutTool);
          setKey("");
          setMessage("");
          setError("");
        }}>
          {tools.map((id) => <option key={id} value={id}>{shortcutTools[id]}（{defaultShortcuts.label(id)}）</option>)}
        </select>
      </label>
      <div className="shortcut-entry">
        <input aria-label="自訂按鍵" placeholder="輸入字母" value={key} aria-describedby={messageId}
          aria-invalid={Boolean(problem)} autoComplete="off" spellCheck={false}
          onFocus={(event) => event.target.select()}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
            if (event.repeat && (event.key === "Enter" || event.key.length === 1)) {
              event.preventDefault();
              return;
            }
            if ((event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) && /^[a-z]$/i.test(event.key)) {
              if ((event.ctrlKey || event.metaKey) && /^[acvxz]$/i.test(event.key)) return;
              setError("請輸入一個英文字母，不可使用組合鍵。");
              if (!event.ctrlKey && !event.metaKey) event.preventDefault();
            } else if (/^[a-z]$/i.test(event.key)) {
              event.currentTarget.select();
            }
          }}
          onChange={(event) => {
            setKey(event.target.value);
            setError("");
            setMessage("");
          }} />
        <button type="submit" className="secondary-button" aria-label="套用快捷鍵"
          disabled={!key || Boolean(problem) || key.toLowerCase() === bindings[tool]}>套用</button>
      </div>
      <div id={messageId} role={problem ? "alert" : "status"}>{problem || message}</div>
    </form>
    {assigned.map((id) => <div key={id} className="shortcut-assignment">
      <span>{shortcutTools[id]}</span><kbd>{bindings[id]!.toUpperCase()}</kbd>
      <button type="button" className="quiet-button" aria-label={`移除${shortcutTools[id]}的自訂快捷鍵`} onClick={() => {
        const next = { ...bindings };
        delete next[id];
        commit(next, `已移除${shortcutTools[id]}的自訂快捷鍵。`);
      }}>×</button>
    </div>)}
    <button type="button" className="text-action" disabled={!assigned.length}
      onClick={() => commit({}, "已恢復預設快捷鍵。")}>恢復預設快捷鍵</button>
  </details>;
}
