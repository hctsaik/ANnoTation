import { preferences } from "./preferences";
/** Key names use KeyboardEvent.key, with Mod standing for either Control or Meta. */
const digits = Array.from({ length: 9 }, (_, index) => String(index + 1));
const arrows = ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"];
const directions = [...arrows, ...arrows.map((key) => "Shift+" + key)];

export type WorkbenchKeyContext = {
  shortcuts?: WorkbenchShortcuts;
  /** Only the polygon draft itself can accept Enter. A drag over it takes precedence. */
  gesture?: boolean | "polygon";
  panMode?: boolean;
  selected?: boolean;
  /** True only if Escape should return focus to a compact panel's trigger. */
  drawer?: boolean;
  workDecisions?: boolean;
  editingDisabled?: boolean;
  originalOnly?: boolean;
};

// The first matching active scope owns the key. Search and gesture are exclusive.
export const workbenchCommands = [
  { scope: "search", id: "previousClassResult", keys: ["ArrowUp"] },
  { scope: "search", id: "nextClassResult", keys: ["ArrowDown"] },
  { scope: "search", id: "acceptClassResult", keys: ["Enter"] },
  { scope: "search", id: "cancelClassSearch", keys: ["Escape"] },
  { scope: "polygon", id: "finishPolygon", keys: ["Enter"] },
  { scope: "gesture", id: "cancelGesture", keys: ["Escape"] },

  { scope: "pan", id: "exitPan", keys: ["Escape"] },
  { scope: "pan", id: "pan", keys: directions },
  { scope: "selected", id: "deselect", keys: ["Escape"] },
  { scope: "selection", id: "moveSelection", keys: directions },
  { scope: "selection", id: "resizeSelection", keys: directions.map((key) => "Alt+" + key) },
  { scope: "selection", id: "deleteSelection", keys: ["Delete", "Backspace"] },
  { scope: "selection", id: "lowerLayer", keys: ["Mod+["] },
  { scope: "selection", id: "raiseLayer", keys: ["Mod+]"] },
  { scope: "idleCanvas", id: "nextImage", keys: ["ArrowRight"] },
  { scope: "idleCanvas", id: "previousImage", keys: ["ArrowLeft"] },

  { scope: "canvas", id: "compareOriginal", keys: ["Shift+c"] },
  { scope: "canvas", id: "holdPan", keys: ["Space"] },
  { scope: "canvas", id: "togglePan", keys: ["h"] },
  { scope: "canvas", id: "zoomIn", keys: ["+", "=", "Shift++"] },
  { scope: "canvas", id: "zoomOut", keys: ["-"] },
  { scope: "canvas", id: "fitImage", keys: ["f", "0"] },
  { scope: "canvas", id: "zoomSelection", keys: ["z"] },
  { scope: "annotatedCanvas", id: "nextObject", keys: ["]"] },
  { scope: "annotatedCanvas", id: "previousObject", keys: ["["] },
  { scope: "edit", id: "copyVectors", keys: ["Mod+c"] },
  { scope: "edit", id: "pasteVectors", keys: ["Mod+v"] },
  { scope: "edit", id: "draw", keys: ["b"] },
  { scope: "edit", id: "select", keys: ["v"] },
  { scope: "edit", id: "toggleLabels", keys: ["l"] },
  { scope: "edit", id: "toggleCrosshair", keys: ["x"] },
  { scope: "edit", id: "findClass", keys: ["/"] },
  { scope: "edit", id: "assignLabel", keys: digits },
  { scope: "edit", id: "undo", keys: ["Mod+z"] },
  { scope: "edit", id: "redo", keys: ["Mod+Shift+z", "Mod+y"] },
  { scope: "canvas", id: "nextImage", keys: ["PageDown"] },
  { scope: "canvas", id: "previousImage", keys: ["PageUp"] },

  { scope: "drawer", id: "closeDrawer", keys: ["Escape"] },
  { scope: "classification", id: "classify", keys: digits },
  { scope: "queue", id: "nextInQueue", keys: ["ArrowDown"] },
  { scope: "queue", id: "previousInQueue", keys: ["ArrowUp"] },
  { scope: "workbench", id: "nextInQueue", keys: ["j"] },
  { scope: "workbench", id: "previousInQueue", keys: ["k"] },
  { scope: "workbench", id: "nextImage", keys: ["n"] },
  { scope: "workbench", id: "previousImage", keys: ["p"] },
  { scope: "advance", id: "saveAndAdvance", keys: ["Enter"] },
  { scope: "decision", id: "verifyAndAdvance", keys: ["Shift+Enter"] },
  { scope: "workbench", id: "nextPending", keys: ["Shift+n"] },
  { scope: "workbench", id: "classify", keys: digits.map((key) => "Shift+" + key) },
  { scope: "workbench", id: "externalTool", keys: ["a"] },
  { scope: "enhancement", id: "toggleEnhancement", keys: ["c"] },
  { scope: "workbench", id: "save", keys: ["Mod+s"] },
  { scope: "workbench", id: "findImage", keys: ["Mod+k"] },
] as const;

type Binding = typeof workbenchCommands[number];
export type WorkbenchCommand = Binding["id"];

// Only tools already present in the workbench can receive an additional plain letter.
export const shortcutTools = {
  draw: "框選", select: "選取", togglePan: "平移", toggleLabels: "顯示標籤",
  toggleCrosshair: "十字輔助線", fitImage: "顯示全圖", zoomSelection: "放大選取框",
  toggleEnhancement: "對比強化", zoomIn: "放大影像", zoomOut: "縮小影像",
  undo: "復原", redo: "重做", nextObject: "下一個物件", previousObject: "上一個物件",
  nextImage: "下一張影像", previousImage: "上一張影像", nextPending: "下一張待標註",
  findClass: "搜尋類別",
} satisfies Partial<Record<WorkbenchCommand, string>>;
export type ShortcutTool = keyof typeof shortcutTools;
export type ShortcutBindings = Partial<Record<ShortcutTool, string>>;
const storageKey = "annotation-workbench-shortcuts";
const commandNames: Partial<Record<WorkbenchCommand, string>> = {
  ...shortcutTools,
  nextInQueue: "清單下一張", previousInQueue: "清單上一張", externalTool: "外部標注工具",
};

export function shortcutConflict(bindings: ShortcutBindings, tool: ShortcutTool, value: string) {
  if (!/^[a-zA-Z]$/.test(value)) return "請輸入一個英文字母，不可使用組合鍵。";
  const key = value.toLowerCase();
  const reserved = workbenchCommands.find((entry) => entry.keys.some((item) => item === key));
  const other = Object.entries(bindings).find(([id, alias]) => id !== tool && alias === key);
  const owner = reserved?.id ?? (other?.[0] as ShortcutTool | undefined);
  return owner ? `${key.toUpperCase()} 已用於「${commandNames[owner] ?? owner}」，請換一個字母。` : "";
}

export function readShortcutBindings(): ShortcutBindings {
  try {
    const stored = JSON.parse(preferences.getItem(storageKey) ?? "null");
    if (stored?.version !== 1 || !stored.bindings || typeof stored.bindings !== "object" || Array.isArray(stored.bindings)) return {};
    const bindings: ShortcutBindings = {};
    for (const [id, key] of Object.entries(stored.bindings)) {
      if (!Object.hasOwn(shortcutTools, id) || typeof key !== "string") return {};
      const tool = id as ShortcutTool;
      if (shortcutConflict(bindings, tool, key)) return {};
      bindings[tool] = key.toLowerCase();
    }
    return bindings;
  } catch {
    return {};
  }
}

export function saveShortcutBindings(bindings: ShortcutBindings) {
  if (Object.keys(bindings).length) preferences.setItem(storageKey, JSON.stringify({ version: 1, bindings }));
  else preferences.removeItem(storageKey);
}

function keyName(chord: string) {
  return chord.replace(/(^|\+)([a-z])$/, (letter) => letter.toUpperCase());
}

function displayChord(chord: string) {
  const special: Record<string, string> = {
    ArrowUp: "↑", ArrowDown: "↓", ArrowLeft: "←", ArrowRight: "→",
    Space: "空白鍵", Escape: "Esc", "-": "−",
  };
  return special[chord] ?? keyName(chord).replace("Mod+", "Ctrl／⌘＋").replaceAll("+", "＋");
}

export function createWorkbenchShortcuts(bindings: ShortcutBindings) {
  const commands = workbenchCommands.map((entry) => {
    const alias = Object.hasOwn(shortcutTools, entry.id) ? bindings[entry.id as ShortcutTool] : undefined;
    return { ...entry, alias, defaultKey: entry.keys[0], keys: alias ? [alias, ...entry.keys] : entry.keys };
  });
  const byId = new Map<WorkbenchCommand, typeof commands>();
  for (const command of commands) {
    const entries = byId.get(command.id) ?? [];
    if (command.scope === "workbench") entries.unshift(command);
    else entries.push(command);
    byId.set(command.id, entries);
  }
  function primary(id: WorkbenchCommand) {
    return byId.get(id)![0];
  }
  function label(id: WorkbenchCommand, count = 9) {
    const keys = primary(id).keys;
    if (id === "classify" || id === "assignLabel") {
      if (count === 0) return "";
      const last = keys[Math.min(count, keys.length) - 1]!;
      return displayChord(keys[0]) + (last === keys[0] ? "" : "–" + last.slice(-1));
    }
    return displayChord(keys[0]);
  }
  function hint(id: WorkbenchCommand) {
    const { alias, defaultKey } = primary(id);
    return alias ? label(id) + "／" + displayChord(defaultKey) : label(id);
  }
  function aria(id: WorkbenchCommand, options: { digit?: number; count?: number } = {}) {
    return byId.get(id)!.flatMap((entry) => entry.keys.slice(0, options.count).flatMap((key) => {
      if (options.digit !== undefined && !key.endsWith(String(options.digit))) return [];
      const name = keyName(key).replace(/\+$/, "Plus");
      return name.startsWith("Mod+") ? [name.replace("Mod+", "Control+"), name.replace("Mod+", "Meta+")] : [name];
    })).join(" ");
  }
  function button(id: WorkbenchCommand, name: string) {
    return { "aria-keyshortcuts": aria(id), title: name + " · " + hint(id) };
  }
  return { commands, label, hint, aria, button };
}

export type WorkbenchShortcuts = ReturnType<typeof createWorkbenchShortcuts>;
export const defaultShortcuts = createWorkbenchShortcuts({});

export function workbenchDigit(event: KeyboardEvent): number {
  // Shift+1 may report "!" (and other symbols vary with the keyboard layout).
  const digit = event.shiftKey ? /^(?:Digit|Numpad)([1-9])$/.exec(event.code)?.[1] : undefined;
  return Number(digit ?? (/^[1-9]$/.test(event.key) ? event.key : 0));
}

function chord(event: KeyboardEvent) {
  const digit = event.shiftKey && workbenchDigit(event);
  const key = digit || (event.key === " " ? "Space" : event.key.length === 1 ? event.key.toLowerCase() : event.key);
  return (event.ctrlKey || event.metaKey ? "Mod+" : "") + (event.altKey ? "Alt+" : "") +
    (event.shiftKey ? "Shift+" : "") + key;
}

const consumed = new WeakSet<KeyboardEvent>();

/** Use the native event at every level. Returning false leaves a command to its owning listener. */
export function dispatchWorkbenchCommand(
  event: KeyboardEvent,
  context: WorkbenchKeyContext,
  run: (command: WorkbenchCommand) => boolean | void,
): boolean {
  if (consumed.has(event) || event.defaultPrevented || event.isComposing || event.keyCode === 229 ||
      (event.ctrlKey && event.metaKey)) return false;
  const key = chord(event);
  const candidates = (context.shortcuts ?? defaultShortcuts).commands.filter((item) => item.keys.some((shortcut) => shortcut === key));
  const confirmDuringGesture = context.gesture && (key === "Enter" || key === "Shift+Enter");
  if (!candidates.length && !confirmDuringGesture) return false;

  const target = event.target instanceof Element ? event.target : document.activeElement;
  if (target?.closest("dialog[open], [role=dialog], [role=alertdialog]") ||
      document.querySelector('dialog[open], [aria-modal="true"]:not([hidden]):not(dialog)')) return false;

  const search = Boolean(target?.closest(".canvas-class-search input"));
  const queue = Boolean(target?.closest(".item-sidebar"));
  const canvas = target instanceof HTMLCanvasElement;
  const editable = canvas && !context.editingDisabled && !context.originalOnly;
  const drawerEscape = key === "Escape" && context.drawer && !context.gesture && queue && target?.matches(".search-box input");
  if (!search && !drawerEscape && ((target instanceof HTMLElement && target.isContentEditable) ||
      target?.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role=textbox], [role=spinbutton], [role=combobox], [role=searchbox]'))) {
    return false;
  }

  function active(scope: Binding["scope"]) {
    if (search) return scope === "search";
    if (context.gesture) return scope === "gesture" ||
      (scope === "polygon" && context.gesture === "polygon" && editable && !context.panMode);
    switch (scope) {
      case "pan": return canvas && context.panMode;
      case "selected": return canvas && context.selected;
      case "selection": return editable && context.selected && !context.panMode;
      case "idleCanvas": return canvas && !context.selected && !context.panMode;
      case "canvas": return canvas;
      case "annotatedCanvas": return canvas && !context.originalOnly;
      case "enhancement": return !context.originalOnly;
      case "edit": return editable;
      case "drawer": return context.drawer;
      case "classification": return Boolean(target?.closest(".classification-card"));
      case "queue": return queue;
      case "advance": return context.workDecisions && (canvas || target === document.body) && !context.panMode;
      case "decision": return context.workDecisions;
      case "workbench": return true;
      default: return false;
    }
  }

  const binding = candidates.find((item) => active(item.scope));
  // Suppress default actions during a gesture (including form submission) and on auto-repeat.
  if (!binding && (search || !context.gesture)) return false;
  if (binding && !event.repeat && run(binding.id) === false) return false;
  event.preventDefault();
  consumed.add(event);
  return true;
}
