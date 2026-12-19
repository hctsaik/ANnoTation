import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { defaultShortcuts } from "./workbenchCommands";

type Props = {
  toolName: string;
  disabled: boolean;
  onLaunch: () => void;
  onSegment?: () => void;
  segmentationReason: string;
  segmentationActive: boolean;
  onImport?: () => void;
  onReturn: () => void;
};

export function ImageTools({ toolName, disabled, onLaunch, onSegment, segmentationReason,
  segmentationActive, onImport, onReturn }: Props) {
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const fromEnd = useRef(false);
  const items = () => Array.from(root.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:enabled') ?? []);

  useLayoutEffect(() => {
    if (open) items().at(fromEnd.current ? -1 : 0)?.focus();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    if (disabled) {
      setOpen(false);
      return;
    }
    function outside(event: PointerEvent) {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(false);
    }
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open, disabled]);

  function run(action: () => void) {
    setOpen(false);
    onReturn();
    action();
  }

  return <div className="image-tools" ref={root}
    onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false); }}
    onKeyDown={(event) => {
      if (event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
      const key = event.key;
      // Leave the actual A command to the workspace's single launch handler.
      if (open && !event.shiftKey && !event.repeat && key.toUpperCase() === defaultShortcuts.label("externalTool")) {
        setOpen(false);
        onReturn();
        return;
      }
      if (open) event.stopPropagation();
      if (open && key === "Tab") setOpen(false);
      if (open && key === "Escape") {
        event.preventDefault();
        setOpen(false);
        trigger.current?.focus();
        return;
      }
      if (key !== "ArrowDown" && key !== "ArrowUp" && !(open && (key === "Home" || key === "End"))) return;
      event.preventDefault();
      if (!open) {
        fromEnd.current = key === "ArrowUp";
        setOpen(true);
        return;
      }
      const buttons = items();
      const index = buttons.findIndex((button) => button === document.activeElement);
      const next = key === "Home" ? 0 : key === "End" ? -1 : (index + (key === "ArrowDown" ? 1 : -1)) % buttons.length;
      buttons.at(next)?.focus();
    }}>
    <button type="button" className="quiet-button image-tools-trigger" ref={trigger}
      id={id} aria-haspopup="menu" aria-expanded={open} aria-controls={open ? id + "-menu" : undefined}
      disabled={disabled} title={segmentationActive ? "Segmentation 編修中" : undefined}
      onClick={() => { fromEnd.current = false; setOpen(!open); }}>
      工具<span aria-hidden="true">⌄</span>
      {segmentationActive && <i className="inspector-model-indicator" aria-hidden="true" />}
    </button>
    {open && <div className="image-tools-menu" role="menu" aria-labelledby={id} id={id + "-menu"}>
      <button type="button" role="menuitem" tabIndex={-1} disabled={disabled} aria-keyshortcuts={defaultShortcuts.aria("externalTool")}
        aria-label={`外部工具 · ${toolName} 開啟目前影像`} onClick={() => run(onLaunch)}>
        <span>用 {toolName} 開啟</span><kbd aria-hidden="true">{defaultShortcuts.label("externalTool")}</kbd>
      </button>
      {onSegment && <button type="button" role="menuitem" tabIndex={-1}
        aria-describedby={segmentationReason && !segmentationActive ? id + "-segment-reason" : undefined}
        disabled={disabled || Boolean(segmentationReason) || segmentationActive} onClick={() => run(onSegment)}>
        {segmentationActive ? "Segmentation 編修中" : "送到 Segmentation"}
      </button>}
      {onSegment && segmentationReason && !segmentationActive &&
        <small id={id + "-segment-reason"} className="segmentation-reason">{segmentationReason}</small>}
      {onImport && <button type="button" role="menuitem" tabIndex={-1} disabled={disabled}
        onClick={() => run(onImport)}>匯入 CV 判定…</button>}
    </div>}
  </div>;
}
