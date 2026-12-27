import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createHash, webcrypto } from "node:crypto";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import App from "./App";
import { ImagePrefetch } from "./imagePrefetch";
import * as assetQueue from "./UnifiedAssetQueue";
import * as canvasModule from "./AnnotationCanvas";
import * as batchEditing from "./batchEditing";
import type { ModelPreview } from "./modelPreview";
import { dispatchWorkbenchCommand, type WorkbenchKeyContext } from "./workbenchCommands";

const mocks = vi.hoisted(() => ({
  api: {
    directoryPickerAvailable: vi.fn(),
    requiresFolderGrant: vi.fn(),
    pickLocalDirectory: vi.fn(),
    previewLocalSource: vi.fn(),
    manifests: vi.fn(),
    workspace: vi.fn(),
    detail: vi.fn(),
    exports: vi.fn(),
    exportPreview: vi.fn(),
    remoteDatasets: vi.fn(),
    pendingLvHandoffs: vi.fn(),
    iwiscTenants: vi.fn(),
    iwiscTasks: vi.fn(),
    registerIwiscTenant: vi.fn(),
    completeIwiscTask: vi.fn(),
    saveAnnotation: vi.fn(),
    createDataset: vi.fn(),
    review: vi.fn(),
    decide: vi.fn(),
    samCapabilities: vi.fn(), samPropose: vi.fn(), samCancel: vi.fn(),
    saveClassification: vi.fn(),
    previewModel: vi.fn(),
    applyModel: vi.fn(),
    uploadLocalModel: vi.fn(),
    launchTool: vi.fn(),
    export: vi.fn(),
    labels: vi.fn(),
    labelAction: vi.fn(),
    prepareSegmentationHandoff: vi.fn(),
    segmentationHandoffImage: vi.fn(),
    enhancements: vi.fn(),
    previewEnhancement: vi.fn(),
    renewFolder: vi.fn(),
    predictionRuns: vi.fn(), sampleQueue: vi.fn(),
    confidencePreferences: vi.fn(),
    saveConfidencePreferences: vi.fn(),
  },
  returnToLv: vi.fn(),
  projectCatalog: vi.fn(() => ({ projects: [] as { id: string; name: string; labels: string[] }[], members: {} as Record<string, string> })),
  openSegmentation: vi.fn(),
  loadImageUrl: vi.fn(),
  loadVersionedImageUrl: vi.fn(),
  loadThumbnailUrl: vi.fn(),
  desktopHost: false,
  nativeAppHost: false,
  pickDirectory: vi.fn(),
  pickExecutable: vi.fn(),
  pickModelFile: vi.fn(),
  pickPythonScript: vi.fn(),
}));

vi.mock("./api", () => ({
  api: mocks.api, loadImageUrl: mocks.loadImageUrl, loadThumbnailUrl: mocks.loadThumbnailUrl,
  loadVersionedImageUrl: mocks.loadVersionedImageUrl,
  request: vi.fn((path: string) => Promise.resolve(path === "/api/projects" ? mocks.projectCatalog()
    : path.endsWith("/recovery") ? { records: [] }
    : path === "/api/external-tools" ? { paths: {} } : { has_session: false, active: false })),
}));
vi.mock("./host", () => ({
  isDesktopHost: () => mocks.desktopHost,
  isNativeAppHost: () => mocks.nativeAppHost,
  returnToLv: mocks.returnToLv,
  supportsNativeFolderPicker: () => mocks.desktopHost || mocks.nativeAppHost,
  pickDirectory: mocks.pickDirectory,
  pickExecutable: mocks.pickExecutable,
  pickModelFile: mocks.pickModelFile,
  pickPythonScript: mocks.pickPythonScript,
}));
vi.mock("./segmentationHandoff", async (importOriginal) => ({
  ...await importOriginal<typeof import("./segmentationHandoff")>(),
  openSegmentation: mocks.openSegmentation,
}));

const manifest = { manifest_id: "demo", name: "Inspection set", source_type: "folder", created_at: "2026-01-01", item_count: 2 };
const initialRevision = "a".repeat(64);
const savedRevision = "b".repeat(64);
const itemA = { item_id: "img-a", name: "panel-a.png", image_url: "image", width: 40, height: 30, has_annotation: true, has_bbox: true, has_classification: true, classification: "OK", shape_count: 1, labels: ["scratch"], review_status: "pending" as const };
const itemB = { item_id: "img-b", name: "panel-b.png", image_url: "image", width: 40, height: 30, has_annotation: false, has_bbox: false, shape_count: 0, labels: [], review_status: "pending" as const };
const workspace = { manifest_id: "demo", manifest_name: "Inspection set", total: 2, annotated: 1, pending: 1, labels: ["scratch"], classification_labels: ["OK", "NG"], annotation_tool: "x-anylabeling", items: [itemA, itemB] };

describe("UI-04A adjacent image prefetch", () => {
  const itemC = { ...itemB, item_id: "img-c" };
  const itemD = { ...itemB, item_id: "img-d" };
  const queue = [itemA, itemB, itemC, itemD];
  const revoke = vi.fn();
  const decode = vi.fn<() => Promise<void>>();
  const response = (url: string, imageRevision: string | null = initialRevision) => ({ url, imageRevision });
  let cache: ImagePrefetch;

  function stubDecodedSize(width: number, height: number) {
    vi.stubGlobal("Image", function () {
      return Object.defineProperties(document.createElement("img"), {
        naturalWidth: { value: width }, naturalHeight: { value: height }, decode: { value: decode },
      });
    });
  }

  beforeEach(() => {
    revoke.mockReset();
    decode.mockReset().mockResolvedValue(undefined);
    mocks.loadVersionedImageUrl.mockReset().mockImplementation(async (_manifest, id) => response("blob:" + id));
    vi.stubGlobal("URL", Object.assign(class extends URL {}, { revokeObjectURL: revoke }));
    stubDecodedSize(40, 30);
    cache = new ImagePrefetch();
  });

  afterEach(() => {
    cache.clear();
    vi.unstubAllGlobals();
  });

  it("decodes only the immediate filtered neighbours and transfers ownership once on a verified hit", async () => {
    const filtered = [itemA, itemC, itemD, itemB];
    await cache.update("demo", filtered, "img-c");
    await cache.update("demo", [...filtered], "img-c");
    expect(mocks.loadVersionedImageUrl.mock.calls.map(([, id]) => id)).toEqual(["img-d", "img-a"]);
    expect(decode).toHaveBeenCalledTimes(2);
    expect(cache.hasReady("demo", "img-c")).toBe(false);
    expect(cache.hasReady("demo", "img-d")).toBe(true);
    expect(cache.take("other", "img-d", initialRevision)).toBeUndefined();
    expect(cache.take("demo", "img-d", initialRevision)).toBe("blob:img-d");
    expect(cache.take("demo", "img-d", initialRevision)).toBeUndefined();
    cache.clear();
    cache.clear();
    expect(revoke.mock.calls).toEqual([["blob:img-a"]]);
  });

  it("cancels queued work on rapid moves, filter and source changes even if the first response arrives last", async () => {
    let finish!: (value: ReturnType<typeof response>) => void;
    mocks.loadVersionedImageUrl.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    const first = cache.update("demo", queue, "img-a");
    const signal = mocks.loadVersionedImageUrl.mock.calls[0][2] as AbortSignal;
    expect(signal.aborted).toBe(false);
    expect(cache.hasReady("demo", "img-b")).toBe(false);
    await cache.update("demo", queue, "img-b");
    expect(signal.aborted).toBe(true);
    await cache.update("demo", queue, "img-c");
    await cache.update("demo", queue, "img-b");
    await cache.update("demo", [itemB, itemD], "img-b");
    expect(cache.hasReady("demo", "img-a")).toBe(false);
    expect(cache.hasReady("demo", "img-c")).toBe(false);
    mocks.loadVersionedImageUrl.mockResolvedValueOnce(response("blob:new", savedRevision));
    await cache.update("new", [itemA, itemB], "img-a");
    finish(response("blob:late"));
    await first;
    expect(cache.take("demo", "img-b", initialRevision)).toBeUndefined();
    expect(cache.take("new", "img-b", savedRevision)).toBe("blob:new");
    expect(revoke.mock.calls.flat().sort()).toEqual([
      "blob:img-a", "blob:img-a", "blob:img-b", "blob:img-c", "blob:img-c", "blob:img-d", "blob:img-d", "blob:late",
    ]);
  });

  it("revokes a URL during decode and does not evict the newer request for the same key", async () => {
    let finish!: () => void;
    decode.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
    mocks.loadVersionedImageUrl.mockResolvedValueOnce(response("blob:old"));
    const old = cache.update("demo", queue, "img-a");
    await waitFor(() => expect(decode).toHaveBeenCalledTimes(1));
    cache.clear();
    expect(revoke).toHaveBeenCalledExactlyOnceWith("blob:old");
    await cache.update("demo", queue, "img-a");
    finish();
    await old;
    expect(cache.take("demo", "img-b", initialRevision)).toBe("blob:img-b");
    expect(revoke).toHaveBeenCalledTimes(1);
  });

  it("drops stale or unverified image versions, including a server without revision headers", async () => {
    await cache.update("demo", queue, "img-a");
    expect(cache.take("demo", "img-b", savedRevision)).toBeUndefined();
    for (const revision of [null, "", "malformed"]) {
      mocks.loadVersionedImageUrl.mockResolvedValueOnce(response("blob:unverified", revision));
      await cache.update("demo", queue, "img-a");
      expect(cache.hasReady("demo", "img-b")).toBe(false);
    }
    expect(revoke).toHaveBeenCalledTimes(4);
    expect(decode).toHaveBeenCalledTimes(1);
  });

  it("reserves at most 64 MiB including pending decodes and skips unknown or oversized neighbours", async () => {
    const large = { ...itemC, width: 4096, height: 4096 };
    let finish!: () => void;
    stubDecodedSize(4096, 4096);
    decode.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
    const pending = cache.update("demo", [itemA, itemB, large], "img-b");
    await waitFor(() => expect(decode).toHaveBeenCalledTimes(1));
    expect(mocks.loadVersionedImageUrl).toHaveBeenCalledExactlyOnceWith("demo", "img-c", expect.any(AbortSignal));
    finish();
    await pending;
    expect(cache.hasReady("demo", "img-c")).toBe(true);
    await cache.update("demo", [{ ...itemA, width: null }, itemB, { ...large, height: 4097 }], "img-b");
    expect(mocks.loadVersionedImageUrl).toHaveBeenCalledTimes(1);
    expect(revoke).toHaveBeenCalledExactlyOnceWith("blob:img-c");
  });

  it("does not retain failed, corrupt or unexpectedly large images and permits retry", async () => {
    mocks.loadVersionedImageUrl.mockRejectedValueOnce(new Error("unavailable"));
    decode.mockRejectedValueOnce(new Error("corrupt image"));
    await cache.update("demo", queue, "img-a");
    expect(cache.hasReady("demo", "img-b")).toBe(false);
    await cache.update("demo", queue, "img-a");
    expect(cache.hasReady("demo", "img-b")).toBe(false);
    await cache.update("demo", [itemA, { ...itemB, width: 20 }], "img-a");
    expect(cache.hasReady("demo", "img-b")).toBe(false);
    expect(revoke).toHaveBeenCalledTimes(2);
    await cache.update("demo", queue, "img-a");
    expect(cache.hasReady("demo", "img-b")).toBe(true);
    await cache.update("demo", [itemB], "img-a");
    await cache.update("demo", [], "img-a");
    expect(cache.hasReady("demo", "img-b")).toBe(false);
    expect(revoke).toHaveBeenCalledTimes(3);
    expect(mocks.loadVersionedImageUrl).toHaveBeenCalledTimes(4);
  });
});

describe("UI-02A / UI-02C workbench command priority", () => {
  const canvas = '<canvas></canvas>';
  const search = '<div class="canvas-class-search"><input role="combobox"></div>';
  const selected = { selected: true };
  const gesture = { selected: true, panMode: true, gesture: true, drawer: true };

  function press(markup: string, init: KeyboardEventInit, context: WorkbenchKeyContext = {}) {
    const host = document.createElement("div");
    host.innerHTML = markup || "<div></div>";
    document.body.append(host);
    try {
      let target: Element = host;
      while (target.firstElementChild) target = target.firstElementChild;
      const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
      const commands: string[] = [];
      // Model local and window listeners seeing the very same native event.
      const dispatch = () => dispatchWorkbenchCommand(event, context, (command) => { commands.push(command); });
      target.addEventListener("keydown", dispatch);
      host.addEventListener("keydown", dispatch);
      target.dispatchEvent(event);
      return { commands, prevented: event.defaultPrevented };
    } finally {
      host.remove();
    }
  }

  const routes: [string, string, KeyboardEventInit, WorkbenchKeyContext, string][] = [
    ["next without Tab", "", { key: "n" }, {}, "nextImage"],
    ["previous on a button", "<button></button>", { key: "P" }, {}, "previousImage"],
    ["next pending", canvas, { key: "N", shiftKey: true }, selected, "nextPending"],
    ["queue down", '<aside class="item-sidebar"><button></button></aside>', { key: "ArrowDown" }, selected, "nextInQueue"],
    ["idle canvas", canvas, { key: "ArrowRight" }, {}, "nextImage"],
    ["selected canvas", canvas, { key: "ArrowRight" }, selected, "moveSelection"],
    ["resize selection", canvas, { key: "ArrowRight", altKey: true, shiftKey: true }, selected, "resizeSelection"],
    ["pan over selection", canvas, { key: "ArrowRight" }, { ...selected, panMode: true }, "pan"],
    ["search down", search, { key: "ArrowDown" }, selected, "nextClassResult"],
    ["search up", search, { key: "ArrowUp" }, {}, "previousClassResult"],
    ["confirm only class", search, { key: "Enter" }, {}, "acceptClassResult"],
    ["cancel only search", search, { key: "Escape" }, gesture, "cancelClassSearch"],
    ["cancel only gesture", canvas, { key: "Escape" }, gesture, "cancelGesture"],
    ["exit only pan", canvas, { key: "Escape" }, { ...selected, panMode: true, drawer: true }, "exitPan"],
    ["deselect before drawer", canvas, { key: "Escape" }, { ...selected, drawer: true }, "deselect"],
    ["dismiss drawer", "<button></button>", { key: "Escape" }, { drawer: true }, "closeDrawer"],
    ["image search Escape", '<aside class="item-sidebar"><label class="search-box"><input></label></aside>', { key: "Escape" }, { drawer: true }, "closeDrawer"],
    ["cycle in read-only mode", canvas, { key: "]" }, { editingDisabled: true }, "nextObject"],
    ["deselect in read-only mode", canvas, { key: "Escape" }, { ...selected, editingDisabled: true }, "deselect"],
    ["box class", canvas, { key: "1", code: "Digit1" }, selected, "assignLabel"],
    ["classification card", '<section class="classification-card"></section>', { key: "1" }, {}, "classify"],
    ["image class on shifted digit", canvas, { key: "!", code: "Digit1", shiftKey: true }, selected, "classify"],
    ["image class on numpad", "", { key: "9", code: "Numpad9", shiftKey: true }, {}, "classify"],
    ["contrast", "", { key: "c" }, {}, "toggleEnhancement"],
    ["external editor", canvas, { key: "a" }, {}, "externalTool"],
    ["undo", canvas, { key: "z", ctrlKey: true }, {}, "undo"],
    ["redo", canvas, { key: "Z", metaKey: true, shiftKey: true }, {}, "redo"],
    ["save", canvas, { key: "s", metaKey: true }, {}, "save"],
    ["find", "", { key: "k", ctrlKey: true }, {}, "findImage"],
  ];
  it.each(routes)("%s dispatches only once", (_, target, init, context, command) => {
    expect(press(target, init, context)).toEqual({ commands: [command], prevented: true });
  });

  it.each([
    ["b", "draw"], ["v", "select"], ["h", "togglePan"], [" ", "holdPan"], ["l", "toggleLabels"],
    ["x", "toggleCrosshair"], ["f", "fitImage"], ["z", "zoomSelection"], ["/", "findClass"],
    ["[", "previousObject"], ["]", "nextObject"], ["PageDown", "nextImage"], ["PageUp", "previousImage"],
    ["j", "nextInQueue"], ["k", "previousInQueue"], ["Delete", "deleteSelection"],
  ])("keeps canvas key %s and suppresses repeat", (key, command) => {
    expect(press(canvas, { key }, selected).commands).toEqual([command]);
    expect(press(canvas, { key, repeat: true }, selected).commands).toEqual([]);
  });

  it.each([
    '<input type="number">', '<input type="search">', "<textarea></textarea>", "<select></select>",
    '<div contenteditable="true"><span></span></div>', '<div role="textbox"></div>',
    '<div role="spinbutton"></div>', '<div role="combobox"></div>', '<dialog open><button></button></dialog>',
  ])("leaves %s to its local handler", (target) => {
    for (const key of ["n", "ArrowDown", "1", "Enter", "Escape"]) {
      expect(press(target, { key })).toEqual({ commands: [], prevented: false });
      expect(press(target, { key }, gesture)).toEqual({ commands: [], prevented: false });
    }
  });

  it("keeps editing shortcuts inactive while viewing the original or a read-only image", () => {
    for (const key of ["1", "Delete", "ArrowRight", "b"]) {
      for (const mode of [{ originalOnly: true }, { editingDisabled: true }]) {
        expect(press(canvas, { key }, { ...selected, ...mode }).commands).toEqual([]);
      }
    }
    for (const key of ["c", "[", "]"]) {
      expect(press(canvas, { key }, { originalOnly: true }).commands).toEqual([]);
    }
  });

  it("GEO-02A routes Enter only to a polygon draft without rebinding P or S", () => {
    const draft = { gesture: "polygon" } as const;
    expect(press(canvas, { key: "Enter" }, draft)).toEqual({ commands: ["finishPolygon"], prevented: true });
    expect(press(canvas, { key: "Enter", shiftKey: true }, draft)).toEqual({ commands: [], prevented: true });
    expect(press(canvas, { key: "Enter" }, { ...draft, panMode: true }).commands).toEqual([]);
    expect(press(canvas, { key: "Enter" }, { ...draft, editingDisabled: true }).commands).toEqual([]);
    expect(press(canvas, { key: "Enter" })).toEqual({ commands: [], prevented: false });
    expect(press(canvas, { key: "p" }).commands).toEqual(["previousImage"]);
    expect(press(canvas, { key: "s" })).toEqual({ commands: [], prevented: false });
    expect(press(canvas, { key: "s", ctrlKey: true }).commands).toEqual(["save"]);
  });

  it("allows a listener to defer to the owner, even for a non-cancelable event", () => {
    const event = new KeyboardEvent("keydown", { key: "n" });
    const owner = vi.fn();
    expect(dispatchWorkbenchCommand(event, {}, () => false)).toBe(false);
    expect(dispatchWorkbenchCommand(event, {}, owner)).toBe(true);
    expect(dispatchWorkbenchCommand(event, {}, owner)).toBe(false);
    expect(owner).toHaveBeenCalledExactlyOnceWith("nextImage");
  });

  it("leaves an open dialog in charge even if focus is outside it", () => {
    const dialog = document.createElement("dialog");
    dialog.open = true;
    document.body.append(dialog);
    try {
      for (const key of ["n", "Enter", "Escape"]) {
        expect(press(canvas, { key }, gesture)).toEqual({ commands: [], prevented: false });
      }
    } finally {
      dialog.remove();
    }
  });

  it.each<KeyboardEventInit>([
    { key: "n" }, { key: "p" }, { key: "Enter" }, { key: "Enter", shiftKey: true },
    { key: "ArrowRight" }, { key: "s", ctrlKey: true }, { key: "k", metaKey: true },
    { key: "!", shiftKey: true, code: "Digit1" }, { key: "a" }, { key: "c" },
  ])("blocks $key during gestures and on auto-repeat", (init) => {
    expect(press(canvas, init, gesture)).toEqual({ commands: [], prevented: true });
    expect(press(canvas, { ...init, repeat: true }, selected).commands).toEqual([]);
  });

  it("does not submit a class twice or close a second layer while holding Escape", () => {
    for (const key of ["Enter", "Escape"]) {
      expect(press(search, { key, repeat: true }, gesture)).toEqual({ commands: [], prevented: true });
    }
    expect(press(canvas, { key: "Escape", repeat: true }, gesture)).toEqual({ commands: [], prevented: true });
    expect(press(canvas, { key: "Tab" }, gesture)).toEqual({ commands: [], prevented: false });
  });

  it.each(["n", "Enter", "Escape", "ArrowUp"])("protects IME composition on %s", (key) => {
    for (const target of [canvas, search, ""]) {
      for (const composition of [{ isComposing: true }, { keyCode: 229 }]) {
        expect(press(target, { key, ...composition }, selected)).toEqual({ commands: [], prevented: false });
      }
    }
  });

  it("reserves Shift+Enter and does not take over unrelated keys or consumed events", () => {
    for (const init of [{ key: "Enter" }, { key: "Enter", shiftKey: true }, { key: "Tab" },
      { key: "f", metaKey: true }, { key: "n", altKey: true }, { key: "g" }]) {
      expect(press(canvas, init, selected)).toEqual({ commands: [], prevented: false });
    }
    const event = new KeyboardEvent("keydown", { key: "n", cancelable: true });
    event.preventDefault();
    const run = vi.fn();
    dispatchWorkbenchCommand(event, {}, run);
    expect(run).not.toHaveBeenCalled();
  });
});

describe("ANnoTation workflow shell", () => {
  beforeEach(() => {
    // Clear one-time return queues as well as call history. A timed-out host
    // picker test must not leak its next selected path into the following test.
    vi.resetAllMocks();
    Object.assign(HTMLDialogElement.prototype, {
      showModal(this: HTMLDialogElement) { this.setAttribute("open", ""); },
      close(this: HTMLDialogElement) { this.removeAttribute("open"); },
    });
    Element.prototype.scrollIntoView = vi.fn();
    mocks.desktopHost = false;
    mocks.nativeAppHost = false;
    mocks.api.directoryPickerAvailable.mockResolvedValue(false);
    mocks.api.requiresFolderGrant.mockResolvedValue(undefined);
    localStorage.clear();
    mocks.api.manifests.mockResolvedValue({ manifests: [manifest] });
    mocks.api.pendingLvHandoffs.mockResolvedValue({ handoffs: [] });
    mocks.api.workspace.mockResolvedValue(workspace);
    mocks.api.enhancements.mockResolvedValue({ recipes: [], display_recipe_id: null, clahe_available: false });
    mocks.api.confidencePreferences.mockResolvedValue({ mode: "all", percentile: 20, threshold: 50, sortLowest: false });
    mocks.api.saveConfidencePreferences.mockImplementation(async (_manifestId, value) => value);
    mocks.api.detail.mockResolvedValue({ item: itemA, annotation: { version: "2.4.0", shapes: [] } });
    mocks.api.exports.mockResolvedValue({ exports: [] });
    mocks.api.exportPreview.mockResolvedValue({
      total_items: 2, included_items: 1, annotated_items: 1, negative_items: 0,
      classified_items: 1, excluded_items: 1, excluded_by_reason: { unfinished_detection: 1 },
      excluded_examples: [{ name: "panel-b.png", reason: "unfinished_detection" }], revision: "a".repeat(64),
    });
    mocks.api.remoteDatasets.mockResolvedValue({ datasets: [{ dataset_id: "remote-1", name: "Remote inspection", item_count: 12 }] });
    mocks.api.iwiscTenants.mockResolvedValue({ tenants: [{ tenant_id: "tenant-1", system_name: "AOI Line 1", server_host_name: "http://aoi.internal", target_format: "coco", has_api_token: true }] });
    mocks.api.iwiscTasks.mockResolvedValue({ tasks: [{ ant_id: "ant-01", ant_active: 0, ant_period: "2026-11", external_context: { lot: "L01" } }] });
    mocks.api.registerIwiscTenant.mockResolvedValue({ tenant_id: "tenant-2", system_name: "AOI Line 2", server_host_name: "http://aoi-2.internal", target_format: "coco", has_api_token: false });
    mocks.api.completeIwiscTask.mockResolvedValue({ task: { task_id: "task-1", ant_id: "ant-01", ant_active: 2, annotated_by: "worker-9", delivery_status: "unsupported" }, delivery: { status: "unsupported", error: false } });
    mocks.api.review.mockResolvedValue({ status: "approved" });
    mocks.api.saveClassification.mockResolvedValue({ classification: "OK" });
    mocks.api.previewModel.mockResolvedValue({ preview_id: "preview-a", model_name: "my model", labels: [], items: [] });
    mocks.api.applyModel.mockResolvedValue({ applied: 1, skipped: 0, errors: 0, detected: 1, items: [] });
    mocks.api.uploadLocalModel.mockResolvedValue({ model_ref: `local-model:${"a".repeat(64)}.pt`, name: "yolo-local.pt", size_bytes: 4 });
    mocks.api.launchTool.mockResolvedValue({ launched: true, tool: "labelme", item_id: "img-a" });
    mocks.api.export.mockResolvedValue({ mode: "done", total_items: 2, annotated_items: 1 });
    mocks.api.labels.mockResolvedValue({
      manifest_id: "demo",
      label_map: { scratch: 1 },
      label_counts: { scratch: 1 },
      near_dupes: [],
      classification_counts: {},
      total_items: 2,
      annotated_xany: 1,
      export_count: 0,
    });
    mocks.api.labelAction.mockResolvedValue({
      updated: 1,
      labels: {
        manifest_id: "demo",
        label_map: { scratch: 1 },
        label_counts: { scratch: 1 },
        near_dupes: [],
        classification_counts: {},
        total_items: 2,
        annotated_xany: 1,
        export_count: 0,
      },
    });
    mocks.loadImageUrl.mockResolvedValue("blob:local-test");
    mocks.loadVersionedImageUrl.mockImplementation(async (manifest, id) => ({
      url: await mocks.loadImageUrl(manifest, id), imageRevision: null,
    }));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("opens the assigned LV manifest ahead of newer entries and returns only after a successful write", async () => {
    nativeParent("null");
    const previous = location.href;
    history.replaceState(null, "", "?manifest_id=demo");
    onTestFinished(() => history.replaceState(null, "", previous));
    mocks.api.manifests.mockResolvedValue({ manifests: [{ ...manifest, manifest_id: "other" }, manifest] });
    mocks.api.workspace.mockResolvedValue({ ...workspace, lv_handoff_id: "cleanlab_exact", labels: ["scratch", "dent"] });
    mocks.api.detail.mockResolvedValueOnce(opened);
    mocks.returnToLv.mockRejectedValueOnce(new Error("timeout")).mockResolvedValue(undefined);
    mocks.api.saveAnnotation.mockRejectedValueOnce(new Error("disk full"))
      .mockResolvedValue({ saved: true, shape_count: 1, revision: savedRevision });
    render(<App />);
    const label = await screen.findByLabelText("第 1 個框選類別");
    expect(mocks.api.workspace.mock.calls[0][0]).toBe("demo");
    fireEvent.change(label, { target: { value: "dent" } });
    fireEvent.click(screen.getByRole("button", { name: "選取第 1 個框選" }));
    const save = screen.getByRole("button", { name: "保存並返回 LV" });
    fireEvent.click(save);
    await screen.findByText(/disk full/);
    expect(mocks.returnToLv).not.toHaveBeenCalled();
    fireEvent.click(save);
    await screen.findByText(/LV 尚未讀回/);
    expect(mocks.returnToLv).toHaveBeenCalledWith("cleanlab_exact", "demo");
    fireEvent.click(save);
    await waitFor(() => expect(mocks.returnToLv).toHaveBeenCalledTimes(2));
    expect(mocks.api.saveAnnotation).toHaveBeenCalledTimes(2);
  });

  it("uses the ordered LV palette instead of global labels even when reopening a batch", async () => {
    layoutFixture();
    mocks.projectCatalog.mockReturnValue({ projects: [{ id: "p", name: "Test", labels: ["unrelated"] }], members: { demo: "p" } });
    mocks.api.workspace.mockResolvedValue({ ...workspace, lv_handoff_id: "cleanlab_exact", labels: ["person", "bus"] });
    mocks.api.detail.mockResolvedValue({ ...opened, item: { ...itemA, class_source_labels: ["spot", "scratch"] } });
    render(<App />);
    const picker = await screen.findByRole("combobox", { name: "目前類別" });
    expect(within(picker).getAllByRole("option").map(o => o.textContent)).toEqual(["spot", "scratch"]);
    expect(picker).toHaveValue("spot");
    expect(screen.queryByRole("button", { name: "快速套用 person" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "快速套用 scratch" })).toBeVisible();
  });

  it("does not silently open the latest dataset for a missing NativeApp manifest", async () => {
    nativeParent("null");
    const previous = location.href;
    history.replaceState(null, "", "?manifest_id=gone");
    onTestFinished(() => history.replaceState(null, "", previous));
    render(<App />);
    await screen.findByText(/找不到指定的 LV 批次/);
    expect(mocks.api.workspace).not.toHaveBeenCalled();
  });

  it("opens a Viewer task in the full workbench and returns only its draft with Cmd+S", async () => {
    layoutFixture();
    const annotation = { version: "5.5.0", imagePath: "transport.png", imageData: null, flags: {},
      imageWidth: 40, imageHeight: 30,
      shapes: [{ label: "scratch", shape_type: "rectangle" as const, flags: {}, group_id: null,
        points: [[2, 2], [22, 16]] as [number, number][] }] };
    const submit = vi.fn();
    mocks.api.workspace.mockResolvedValue({ ...workspace, total: 1, pending: 0, items: [itemA] });
    mocks.api.detail.mockResolvedValue({ item: itemA, annotation, revision: savedRevision });
    render(<App viewer={{ manifest: "demo", item: itemA.item_id, taskId: "e".repeat(32), labels: ["scratch"],
      annotation, preview: "", saving: false, error: "", submit }} />);
    expect(await screen.findByText(/儲存並返回 Viewer/)).toBeEnabled();
    expect(screen.getAllByText(/AI 預標注/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/SAM 遮罩/).length).toBeGreaterThan(0);
    expect(screen.queryByRole("combobox", { name: "目前資料集" })).toBeNull();
    expect(mocks.api.manifests).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: "s", code: "KeyS", metaKey: true });
    await waitFor(() => expect(submit).toHaveBeenCalledWith(annotation));
  });

  it("UI-01B restores a dataset and exposes only the three released workflow views", async () => {
    vi.stubEnv("MODE", "production");
    layoutFixture();
    render(<App />);
    expect(await screen.findByRole("heading", { name: "標注工作台" })).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "目前資料集" })).toHaveDisplayValue("Inspection set · 2 張");
    const stages = within(screen.getByRole("navigation", { name: "工作流程" }));
    const buttons = stages.getAllByRole("button");
    expect(buttons).toHaveLength(3);
    expect(buttons[0]).toHaveAccessibleName("資料集");
    expect(buttons[1]).toHaveAccessibleName("標注工作台");
    expect(buttons[2]).toHaveAccessibleName("匯出");
    const user = userEvent.setup();
    await user.click(buttons[0]);
    expect(stages.getAllByRole("button")).toHaveLength(3);
    await user.click(buttons[1]);
    const trigger = await screen.findByRole("button", { name: "工具" });
    const header = within(trigger.closest<HTMLElement>(".image-header")!);
    expect(header.getAllByRole("button", { name: "工具" })).toHaveLength(1);
    expect(header.queryByText(/X-AnyLabeling|Segmentation|匯入 CV/)).not.toBeInTheDocument();
    await user.click(trigger);
    const menu = within(header.getByRole("menu", { name: "工具" }));
    expect(menu.getAllByRole("menuitem")).toHaveLength(1);
    expect(menu.getByRole("menuitem", { name: /X-AnyLabeling/ })).toHaveFocus();
    await user.keyboard("{ArrowDown}{Escape}");
    expect(trigger).toHaveFocus();
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(mocks.api.launchTool).not.toHaveBeenCalled();
    expect(mocks.api.detail.mock.calls.map((call) => call[1])).not.toContain("img-b");
    await user.click(trigger);
    await user.click(screen.getByRole("button", { name: "選取" }));
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(screen.getByLabelText("圖片與標注框")).toHaveFocus();
    await user.click(trigger);
    await user.keyboard("a");
    await waitFor(() => expect(mocks.api.launchTool).toHaveBeenCalledTimes(1));
    expect(mocks.api.launchTool).toHaveBeenCalledWith("demo", "img-a", "x-anylabeling", "");
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(screen.getByLabelText("圖片與標注框")).toHaveFocus();
  });

  const draftBox = { label: "scratch", shape_type: "rectangle", points: [[2, 2], [20, 20]] };
  const opened = { item: itemA, annotation: { shapes: [draftBox] }, revision: initialRevision, image_revision: "1".repeat(64) };
  const external = { ...opened, annotation: { shapes: [{ ...draftBox, label: "stain", points: [[3, 3], [21, 21]] }] }, revision: savedRevision };

  function layoutFixture(compact = false) {
    const context = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    onTestFinished(() => context.mockRestore());
    const query = Object.assign(new EventTarget(), { matches: compact });
    vi.stubGlobal("matchMedia", vi.fn(() => query));
    mocks.api.detail.mockResolvedValue({
      ...opened, item: { ...itemA, shape_count: 20 },
      annotation: { imageWidth: 40, imageHeight: 30, shapes: Array.from({ length: 20 }, () => ({ ...draftBox })) },
    });
    return (matches: boolean) => {
      query.matches = matches;
      act(() => { query.dispatchEvent(new Event("change")); });
    };
  }

  function keyboardFixture() {
    layoutFixture();
    mocks.api.workspace.mockResolvedValue({ ...workspace, labels: ["scratch", "stain", "dent"] });
    mocks.api.detail.mockImplementation(async (_manifest, id) => ({
      ...opened, item: id === itemA.item_id ? itemA : itemB,
      annotation: { imageWidth: 40, imageHeight: 30, shapes: id === itemA.item_id ? [draftBox] : [] },
    }));
    mocks.api.saveAnnotation.mockResolvedValue({ revision: savedRevision });
  }

  async function shortcutSettings(user: ReturnType<typeof userEvent.setup>) {
    await user.click(await screen.findByRole("tab", { name: "設定" }));
    await user.click(screen.getByText("自訂快捷鍵"));
    const panel = within(screen.getByRole("tabpanel", { name: "設定" }));
    return {
      tool: panel.getByRole("combobox", { name: "指定工具" }),
      key: panel.getByRole("textbox", { name: "自訂按鍵" }),
      apply: panel.getByRole("button", { name: "套用快捷鍵" }),
      reset: panel.getByRole("button", { name: "恢復預設快捷鍵" }),
    };
  }

  it("UI-02B rejects occupied keys and keeps the tool, help, ARIA, reload and reset in sync", async () => {
    keyboardFixture();
    const user = userEvent.setup();
    const view = render(<App />);
    const settings = await shortcutSettings(user);
    await user.selectOptions(settings.tool, "draw");
    const draw = screen.getByRole("button", { name: "框選" });
    await user.type(settings.key, "p");
    expect(screen.getByRole("alert")).toHaveTextContent(/P.*上一張影像/);
    expect(settings.apply).toBeDisabled();
    expect(draw).toHaveAttribute("aria-keyshortcuts", "B");
    expect(localStorage.getItem("annotation-workbench-shortcuts")).toBeNull();
    await user.keyboard("g");
    await user.click(settings.apply);
    expect(draw).toHaveAttribute("aria-keyshortcuts", "G B");
    expect(draw).toHaveAttribute("title", expect.stringContaining("G"));
    expect(draw.querySelector("kbd")).toHaveTextContent("G");
    await user.click(screen.getByText("畫布快捷鍵"));
    expect(screen.getByText("工具與顯示").nextElementSibling).toHaveTextContent(/G.*框選/);
    expect(screen.getByLabelText("目前類別")).toHaveAttribute("aria-keyshortcuts", "1 2 3");
    expect(screen.getByText("整張影像分類").nextElementSibling).toHaveTextContent("Shift＋1–2");
    expect(screen.getByRole("button", { name: "保存標注" })).toHaveAttribute("aria-keyshortcuts", "Control+S Meta+S");
    expect(JSON.parse(localStorage.getItem("annotation-workbench-shortcuts")!)).toEqual({ version: 1, bindings: { draw: "g" } });
    await user.selectOptions(settings.tool, "toggleEnhancement");
    await user.clear(settings.key);
    await user.type(settings.key, "G");
    expect(screen.getByRole("alert")).toHaveTextContent(/G.*框選/);
    expect(settings.apply).toBeDisabled();
    view.unmount();

    render(<App />);
    const canvas = await screen.findByLabelText("圖片與標注框");
    const drawAgain = screen.getByRole("button", { name: "框選" });
    expect(drawAgain).toHaveAttribute("aria-keyshortcuts", "G B");
    canvas.focus();
    await user.keyboard("v");
    expect(drawAgain).toHaveAttribute("aria-pressed", "false");
    await user.keyboard("g");
    expect(drawAgain).toHaveAttribute("aria-pressed", "true");
    await user.keyboard("vb");
    expect(drawAgain).toHaveAttribute("aria-pressed", "true");
    const reloaded = await shortcutSettings(user);
    await user.click(reloaded.reset);
    expect(drawAgain).toHaveAttribute("aria-keyshortcuts", "B");
    expect(drawAgain.querySelector("kbd")).toHaveTextContent("B");
    expect(screen.getByText("工具與顯示").nextElementSibling).not.toHaveTextContent("G");
    expect(localStorage.getItem("annotation-workbench-shortcuts")).toBeNull();
    canvas.focus();
    await user.keyboard("vg");
    expect(drawAgain).toHaveAttribute("aria-pressed", "false");
    expect(mocks.api.detail).toHaveBeenCalledTimes(2);
    expect(mocks.api.saveAnnotation).not.toHaveBeenCalled();
  });

  it("UI-02B binds a global display tool but never steals typing or changes a box", async () => {
    keyboardFixture();
    const user = userEvent.setup();
    render(<App />);
    const settings = await shortcutSettings(user);
    await user.selectOptions(settings.tool, "toggleEnhancement");
    for (const key of ["1", "Ctrl+G", "gg", "ArrowRight", "／", "字"]) {
      fireEvent.change(settings.key, { target: { value: key } });
      expect(settings.apply).toBeDisabled();
      expect(screen.getByRole("alert")).toHaveTextContent("英文字母");
    }
    fireEvent.change(settings.key, { target: { value: "G" } });
    await user.click(settings.apply);
    await user.click(screen.getByText("輔助"));
    const enhance = screen.getByRole("button", { name: "強化對比與飽和度" });
    expect(enhance).toHaveAttribute("aria-keyshortcuts", "G C");
    const search = screen.getByLabelText("搜尋影像名稱或資料夾");
    await user.type(search, "g");
    expect(search).toHaveValue("g");
    expect(enhance).toHaveAttribute("aria-pressed", "false");
    const canvas = screen.getByLabelText("圖片與標注框");
    canvas.focus();
    await user.keyboard("g");
    expect(enhance).toHaveAttribute("aria-pressed", "true");
    fireEvent.keyDown(canvas, { key: "g", repeat: true });
    fireEvent.keyDown(canvas, { key: "g", ctrlKey: true });
    expect(enhance).toHaveAttribute("aria-pressed", "true");
    await user.keyboard("c");
    expect(enhance).toHaveAttribute("aria-pressed", "false");
    expect(mocks.api.saveAnnotation).not.toHaveBeenCalled();
  });

  it("UI-02B lets a user remove just one alias, and keeps active keys if saving fails", async () => {
    keyboardFixture();
    localStorage.setItem("annotation-workbench-shortcuts", '{"version":1,"bindings":{"draw":"g","select":"t"}}');
    const user = userEvent.setup();
    render(<App />);
    const settings = await shortcutSettings(user);
    const draw = screen.getByRole("button", { name: "框選" });
    const select = screen.getByRole("button", { name: "選取" });
    const remove = screen.getByRole("button", { name: "移除框選的自訂快捷鍵" });
    const write = vi.spyOn(Storage.prototype, "setItem").mockImplementationOnce(() => { throw new Error("quota"); });
    onTestFinished(() => write.mockRestore());
    await user.click(remove);
    expect(screen.getByRole("alert")).toHaveTextContent("無法儲存快捷鍵");
    expect(draw).toHaveAttribute("aria-keyshortcuts", "G B");
    await user.click(remove);
    expect(draw).toHaveAttribute("aria-keyshortcuts", "B");
    expect(select).toHaveAttribute("aria-keyshortcuts", "T V");
    await user.selectOptions(settings.tool, "togglePan");
    await user.type(settings.key, "g");
    await user.click(settings.apply);
    expect(screen.getByRole("button", { name: "平移" })).toHaveAttribute("aria-keyshortcuts", "G H");
    expect(JSON.parse(localStorage.getItem("annotation-workbench-shortcuts")!).bindings).toEqual({ select: "t", togglePan: "g" });
  });

  it.each([
    "{broken", "null", '{"version":2,"bindings":{"draw":"g"}}',
    '{"version":1,"bindings":{"draw":"p"}}', '{"version":1,"bindings":{"save":"g"}}',
    '{"version":1,"bindings":{"draw":"g","select":"G"}}', '{"version":1,"bindings":{"select":"Ctrl+G"}}',
    '{"version":1,"bindings":{"draw":"g","futureTool":"t"}}', '{"version":1,"bindings":{"__proto__":"g"}}',
    '{"version":1,"bindings":{"draw":7}}',
  ])("UI-02B safely falls back for invalid stored settings %s", async (stored) => {
    keyboardFixture();
    localStorage.setItem("annotation-workbench-shortcuts", stored);
    render(<App />);
    const canvas = await screen.findByLabelText("圖片與標注框");
    const draw = screen.getByRole("button", { name: "框選" });
    expect(draw).toHaveAttribute("aria-keyshortcuts", "B");
    canvas.focus();
    fireEvent.keyDown(canvas, { key: "v" });
    fireEvent.keyDown(canvas, { key: "g" });
    expect(draw).toHaveAttribute("aria-pressed", "false");
    fireEvent.keyDown(canvas, { key: "b" });
    expect(draw).toHaveAttribute("aria-pressed", "true");
  });

  it("UI-02A opens a folder and accepts N and P without Tab, then moves only the selected box by one pixel", async () => {
    keyboardFixture();
    mocks.api.manifests.mockResolvedValueOnce({ manifests: [] });
    mocks.api.createDataset.mockResolvedValue(manifest);
    const user = userEvent.setup();
    const folder = await showSourceForm();
    await user.type(folder, "/inspection");
    await user.click(screen.getByRole("button", { name: /開啟資料夾並開始標注/ }));
    await screen.findByLabelText("圖片與標注框");
    expect(mocks.api.createDataset).toHaveBeenCalledTimes(1);
    await user.keyboard("n");
    await waitFor(() => expect(screen.getByRole("button", { name: /panel-b\.png/ })).toHaveAttribute("aria-current", "true"));
    expect(await screen.findByLabelText("圖片與標注框")).toHaveFocus();
    await user.keyboard("p");
    await screen.findByLabelText("第 1 個框選類別");
    const canvas = screen.getByLabelText("圖片與標注框");
    expect(canvas).toHaveFocus();
    await user.keyboard("]{ArrowRight}");
    fireEvent.keyDown(canvas, { key: "ArrowRight", repeat: true });
    await user.keyboard("{Control>}s{/Control}");
    expect(mocks.api.detail.mock.calls.map((call) => call[1])).toEqual(["img-a", "img-b", "img-a"]);
    expect(mocks.api.saveAnnotation).toHaveBeenCalledExactlyOnceWith("demo", "img-a",
      expect.objectContaining({ shapes: [{ ...draftBox, points: [[3, 2], [21, 20]] }] }), initialRevision);
    expect(canvas).toHaveFocus();
  });

  it("UI-02A keeps queue arrows in the list, then restores canvas focus from class search", async () => {
    keyboardFixture();
    const user = userEvent.setup();
    render(<App />);
    await screen.findByLabelText("圖片與標注框");
    const first = screen.getByRole("button", { name: /panel-a\.png/ });
    const second = screen.getByRole("button", { name: /panel-b\.png/ });
    first.focus();
    await user.keyboard("{ArrowDown}");
    expect(second).toHaveAttribute("aria-current", "true");
    expect(second).toHaveFocus();
    await user.keyboard("{ArrowUp}");
    expect(first).toHaveFocus();
    await screen.findByLabelText("第 1 個框選類別");
    await user.keyboard("n");
    const canvas = await screen.findByLabelText("圖片與標注框");
    expect(canvas).toHaveFocus();
    await user.keyboard("/s");
    const search = screen.getByRole("combobox", { name: "搜尋框選類別" });
    expect(search).toHaveFocus();
    await user.keyboard("{ArrowDown}");
    fireEvent.keyDown(search, { key: "ArrowDown", repeat: true });
    fireEvent.keyDown(search, { key: "Enter", repeat: true });
    expect(search).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(canvas).toHaveFocus();
    expect(screen.getByLabelText("目前類別")).toHaveValue("stain");
    expect(mocks.api.detail.mock.calls.map((call) => call[1])).toEqual(["img-a", "img-b", "img-a", "img-b"]);
    expect(mocks.api.saveClassification).not.toHaveBeenCalled();
  });

  it("UI-02A does not reclaim focus if the user starts searching while the next image loads", async () => {
    keyboardFixture();
    const user = userEvent.setup();
    render(<App />);
    const canvas = await screen.findByLabelText("圖片與標注框");
    let finish!: () => void;
    mocks.api.detail.mockReturnValueOnce(new Promise((resolve) => {
      finish = () => resolve({ item: itemB, annotation: { imageWidth: 40, imageHeight: 30, shapes: [] } });
    }));
    canvas.focus();
    await user.keyboard("n");
    expect(mocks.api.detail).toHaveBeenLastCalledWith("demo", "img-b", expect.any(AbortSignal));
    await user.keyboard("{Meta>}k{/Meta}panel");
    const search = screen.getByLabelText("搜尋影像名稱或資料夾");
    expect(search).toHaveFocus();
    await act(async () => finish());
    expect(await screen.findByLabelText("圖片與標注框")).not.toBe(canvas);
    expect(search).toHaveFocus();
    expect(search).toHaveValue("panel");
    expect(mocks.api.detail).toHaveBeenCalledTimes(2);
  });

  it("UI-02A distinguishes an idle arrow from IME, modal and in-progress gesture keys", async () => {
    keyboardFixture();
    render(<App />);
    const canvas = await screen.findByLabelText("圖片與標注框") as HTMLCanvasElement;
    canvas.focus();
    fireEvent.keyDown(canvas, { key: "n", keyCode: 229 });
    fireEvent.keyDown(canvas, { key: "n", repeat: true });
    const modal = document.createElement("dialog");
    document.body.append(modal);
    modal.showModal();
    try {
      fireEvent.keyDown(canvas, { key: "n" });
    } finally {
      modal.remove();
    }
    expect(mocks.api.detail).toHaveBeenCalledTimes(1);
    canvas.setPointerCapture = vi.fn();
    vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 40, 30));
    fireEvent(canvas, Object.assign(new MouseEvent("pointerdown", { bubbles: true, clientX: 4, clientY: 3, shiftKey: true }), { pointerId: 1 }));
    expect(fireEvent.keyDown(canvas, { key: "k", ctrlKey: true })).toBe(false);
    fireEvent.keyDown(canvas, { key: "n" });
    fireEvent.keyDown(canvas, { key: "Enter" });
    fireEvent.keyDown(canvas, { key: "Escape" });
    await act(async () => { await new Promise(requestAnimationFrame); });
    expect(canvas).toHaveFocus();
    expect(mocks.api.detail).toHaveBeenCalledTimes(1);
    expect(mocks.api.saveAnnotation).not.toHaveBeenCalled();
    fireEvent.keyDown(canvas, { key: "ArrowRight" });
    await waitFor(() => expect(mocks.api.detail).toHaveBeenCalledWith("demo", "img-b", expect.any(AbortSignal)));
    expect(await screen.findByLabelText("圖片與標注框")).toHaveFocus();
  });

  it("UI-01A toggles each wide panel independently and restores the previous layout, selection and zoom", async () => {
    layoutFixture();
    const user = userEvent.setup();
    const view = render(<App />);
    const canvas = await screen.findByLabelText("圖片與標注框");
    const queue = screen.getByRole("complementary", { name: "影像佇列" });
    const inspector = screen.getByRole("complementary", { name: "標注檢查器" });
    const left = screen.getByRole("button", { name: "影像側欄" });
    const right = screen.getByRole("button", { name: "檢查器" });
    await user.click(screen.getByRole("button", { name: "選取第 20 個框選" }));
    await user.click(screen.getByRole("button", { name: "放大影像" }));
    await user.click(left);
    expect(left).toHaveFocus();
    expect(left).toHaveAttribute("aria-expanded", "false");
    expect(queue).not.toBeVisible();
    expect(inspector).toBeVisible();
    await user.click(right);
    expect(right).toHaveFocus();
    expect(inspector).not.toBeVisible();
    await user.click(left);
    expect(queue).toBeVisible();
    await user.click(screen.getByRole("button", { name: "專注畫布" }));
    expect(canvas).toHaveFocus();
    expect(queue).not.toBeVisible();
    expect(inspector).not.toBeVisible();
    await user.click(screen.getByRole("button", { name: "還原工作台" }));
    expect(queue).toBeVisible();
    expect(inspector).not.toBeVisible();
    expect(screen.getByRole("button", { name: "專注畫布" })).toHaveFocus();
    await user.click(right);
    expect(screen.getByRole("button", { name: "選取第 20 個框選" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("group", { name: "影像縮放與平移" })).toHaveTextContent("110%");
    expect(screen.getByLabelText("圖片與標注框")).toBe(canvas);
    expect(mocks.api.detail).toHaveBeenCalledTimes(1);
    await user.click(left);
    view.unmount();
    render(<App />);
    await screen.findByLabelText("圖片與標注框");
    expect(screen.getByRole("button", { name: "影像側欄" })).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByRole("button", { name: "檢查器" })).toHaveAttribute("aria-expanded", "true");
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    await waitFor(() => expect(screen.getByLabelText("搜尋影像名稱或資料夾")).toHaveFocus());
    expect(screen.getByRole("complementary", { name: "影像佇列" })).toBeVisible();
  });

  it("UI-01A compact drawers return Escape to their triggers without changing the selected box or desktop preferences", async () => {
    const resize = layoutFixture(true);
    const user = userEvent.setup();
    render(<App />);
    const canvas = await screen.findByLabelText("圖片與標注框");
    const left = screen.getByRole("button", { name: "影像清單" });
    const right = screen.getByRole("button", { name: "檢查器" });
    expect(left).toHaveAttribute("aria-expanded", "false");
    await user.click(screen.getByRole("button", { name: "選取第 20 個框選" }));
    await user.click(screen.getByRole("button", { name: "放大影像" }));
    await user.click(left);
    expect(screen.getByRole("complementary", { name: "影像佇列" })).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: "Escape", isComposing: true });
    expect(left).toHaveAttribute("aria-expanded", "true");
    await user.keyboard("{Escape}");
    expect(left).toHaveFocus();
    expect(left).toHaveAttribute("aria-expanded", "false");
    await user.click(right);
    expect(right).toHaveAttribute("aria-expanded", "false");
    await user.click(right);
    expect(screen.getByRole("tab", { name: "物件" })).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(right).toHaveFocus();
    expect(right).toHaveAttribute("aria-expanded", "false");
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    await waitFor(() => expect(screen.getByLabelText("搜尋影像名稱或資料夾")).toHaveFocus());
    await user.keyboard("{Escape}");
    expect(left).toHaveFocus();
    resize(false);
    expect(screen.getByRole("complementary", { name: "影像佇列" })).toBeVisible();
    expect(screen.getByRole("button", { name: "選取第 20 個框選" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("group", { name: "影像縮放與平移" })).toHaveTextContent("110%");
    expect(screen.getByLabelText("圖片與標注框")).toBe(canvas);
    expect(mocks.api.saveAnnotation).not.toHaveBeenCalled();
  });

  it("UI-01A restores an open queue after focus mode and returns to the canvas on choosing the current image", async () => {
    layoutFixture(true);
    const user = userEvent.setup();
    render(<App />);
    const canvas = await screen.findByLabelText("圖片與標注框");
    const left = screen.getByRole("button", { name: "影像清單" });
    await user.click(screen.getByRole("button", { name: "檢查器" }));
    await user.click(left);
    await user.click(screen.getByRole("button", { name: "專注畫布" }));
    expect(canvas).toHaveFocus();
    await user.click(screen.getByRole("button", { name: "還原工作台" }));
    expect(left).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("button", { name: "檢查器" })).toHaveAttribute("aria-expanded", "false");
    await user.click(screen.getByRole("button", { name: /panel-a\.png/ }));
    expect(left).toHaveAttribute("aria-expanded", "false");
    expect(canvas).toHaveFocus();
    expect(mocks.api.detail).toHaveBeenCalledTimes(1);
  });

  function closeBlocked() {
    const event = new Event("beforeunload", { cancelable: true });
    fireEvent(window, event);
    return event.defaultPrevented;
  }

  function nativeParent(origin = "http://127.0.0.1:4162") {
    mocks.nativeAppHost = true;
    const postMessage = vi.fn();
    const parent = { postMessage } as unknown as Window;
    vi.stubGlobal("parent", parent);
    const referrer = vi.spyOn(document, "referrer", "get").mockReturnValue(origin === "null" ? "" : origin + "/index.html");
    onTestFinished(() => referrer.mockRestore());
    function send(data: object, source = parent, from = origin) {
      fireEvent(window, new MessageEvent("message", { data, source, origin: from }));
    }
    function request(id: string, allow: boolean) {
      const count = postMessage.mock.calls.length;
      send({ type: "NATIVEAPP_CLOSE_REQUEST", request_id: id });
      expect(postMessage).toHaveBeenCalledTimes(count + 1);
      expect(postMessage).toHaveBeenLastCalledWith({ type: "NATIVEAPP_CLOSE_RESULT", request_id: id, allow },
        origin === "null" ? "*" : origin);
    }
    return { postMessage, send, request, parent };
  }

  it("UI-01B offers the integrated CV picker only inside Tools and verifies the selected image without writing annotations", async () => {
    vi.stubEnv("MODE", "production");
    const host = nativeParent();
    const user = userEvent.setup();
    const bytes = new TextEncoder().encode("fixture-image");
    const sha = createHash("sha256").update(bytes).digest("hex");
    vi.stubGlobal("crypto", webcrypto);
    const fetchBlob = vi.fn(async () => ({ ok: true, arrayBuffer: async () => bytes.buffer }));
    vi.stubGlobal("fetch", fetchBlob);
    mocks.api.detail.mockResolvedValue(opened);
    render(<App />);
    const trigger = await screen.findByRole("button", { name: "工具" });
    const header = trigger.closest(".image-header-actions")!;
    const picker = screen.getByLabelText("CV 判定 JSON") as HTMLInputElement;
    const choose = vi.spyOn(picker, "click").mockImplementation(() => {});
    expect(screen.queryByText(/匯入 CV 判定/)).not.toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "CV Image Viewer 判定" })).not.toBeInTheDocument();
    await user.click(trigger);
    expect(screen.queryByText(/送到 Segmentation/)).not.toBeInTheDocument();
    host.send({ type: "NATIVEAPP_SEGMENTATION_CAPABILITIES", available: true });
    const menu = screen.getByRole("menu", { name: "工具" });
    expect(header).toContainElement(menu);
    expect(within(menu).getAllByRole("menuitem")).toHaveLength(3);
    expect(within(menu).getAllByText(/X-AnyLabeling/)).toHaveLength(1);
    await user.keyboard("{ArrowDown}");
    expect(within(menu).getByRole("menuitem", { name: "送到 Segmentation" })).toHaveFocus();
    await user.keyboard("{ArrowDown}");
    expect(within(menu).getByRole("menuitem", { name: /匯入 CV 判定/ })).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(choose).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(fetchBlob).not.toHaveBeenCalled();

    function importDecisions(hash: string) {
      const rows = [{ image: "panel-a.png", box_reviews: [{
        class_name: "scratch", label_source: "dataset_annotations", bbox_format: "normalized_xywh",
        bbox: [2 / 40, 2 / 30, 18 / 40, 18 / 30], verdict: "false_alarm", false_reason: "反光", source_sha256: hash,
      }] }];
      fireEvent.change(picker, { target: { files: [{ name: "review.json", size: 512, text: async () => JSON.stringify(rows) }] } });
    }
    await user.click(screen.getByRole("button", { name: "檢查器" }));
    importDecisions(sha);
    const result = await screen.findByRole("region", { name: "CV Image Viewer 判定" });
    expect(header).not.toContainElement(result);
    expect(await within(result).findByText(/反光/)).toBeVisible();
    expect(result).toHaveTextContent("已核對 1 個框");
    expect(fetchBlob).toHaveBeenCalledWith("blob:local-test", expect.anything());
    importDecisions("0".repeat(64));
    expect(await screen.findByText(/報告中的原圖與目前影像內容不同/)).toBeVisible();
    expect(screen.queryByText(/反光/)).not.toBeInTheDocument();
    fireEvent.change(picker, { target: { files: [{ name: "broken.json", size: 1, text: async () => "{" }] } });
    expect(await screen.findByText("請選擇有效的 JSON 檔。")).toBeVisible();
    expect(screen.queryByText(/報告中的原圖與目前影像內容不同/)).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "關閉 CV 判定" }));
    expect(screen.queryByRole("region", { name: "CV Image Viewer 判定" })).not.toBeInTheDocument();
    expect(mocks.api.saveAnnotation).not.toHaveBeenCalled();
    expect(mocks.api.launchTool).not.toHaveBeenCalled();
    expect(mocks.api.prepareSegmentationHandoff).not.toHaveBeenCalled();
  });

  it("FND-04A announces close_prompt once, denies a pending load and waits for a fresh host request", async () => {
    const host = nativeParent();
    let finish!: () => void;
    const pending = new Promise<string>((resolve) => { finish = () => resolve("blob:ready"); });
    mocks.loadImageUrl.mockReturnValue(pending);
    const { unmount } = render(<StrictMode><App /></StrictMode>);
    await screen.findByRole("button", { name: "下一張影像" });
    expect(host.postMessage.mock.calls.filter(([data]) => data.type === "NATIVEAPP_READY")).toEqual([
      [{ type: "NATIVEAPP_READY", capabilities: ["close_prompt"] }, "http://127.0.0.1:4162"],
    ]);
    host.request("close-loading", false);
    expect(screen.getByText("載入中，請稍後再關閉")).toBeVisible();
    const count = host.postMessage.mock.calls.length;
    await act(async () => finish());
    expect(screen.queryByText("載入中，請稍後再關閉")).not.toBeInTheDocument();
    expect(host.postMessage).toHaveBeenCalledTimes(count);
    host.request("11ff217e-1591-456f-8ca4-e7ff185599ef", true);
    unmount();
    host.send({ type: "NATIVEAPP_CLOSE_REQUEST", request_id: "after-unmount" });
    expect(host.postMessage).toHaveBeenCalledTimes(count + 1);
  });

  it("FND-04B ignores the wrong window, origin, message type and malformed request IDs", async () => {
    const host = nativeParent();
    const label = await editBeforeNavigation();
    const request = { type: "NATIVEAPP_CLOSE_REQUEST", request_id: "untrusted" };
    host.postMessage.mockClear();
    host.send(request, window);
    host.send(request, host.parent, "http://127.0.0.1:4163");
    host.send(request, host.parent, "null");
    host.send({ ...request, type: "NATIVEAPP_CLOSE_RESULT" });
    for (const request_id of [undefined, null, true, 3, {}, [], "", "   ", "a\nb"]) host.send({ ...request, request_id });
    expect(host.postMessage).not.toHaveBeenCalled();
    expect(screen.queryByText(/標注尚未儲存，請先/)).not.toBeInTheDocument();
    host.request("trusted", false);
    expect(screen.getByText(/標注尚未儲存，請先/)).toBeVisible();
    expect(label).toHaveValue("dent");
    expect(mocks.api.saveAnnotation).not.toHaveBeenCalled();
  });

  it("FND-04B denies close during a write and after failure until a manual retry succeeds", async () => {
    const host = nativeParent("null");
    let fail!: () => void;
    mocks.api.saveAnnotation.mockReturnValueOnce(new Promise((_, reject) => { fail = () => reject(new Error("磁碟空間不足")); }))
      .mockResolvedValue({ saved: true, shape_count: 1, revision: savedRevision });
    const label = await editBeforeNavigation();
    const save = screen.getByRole("button", { name: "保存標注" });
    fireEvent.click(save);
    host.request("writing", false);
    expect(screen.getByText(/正在寫入/)).toBeVisible();
    await act(async () => fail());
    host.request("failed", false);
    expect(screen.getByRole("alert")).toHaveTextContent("磁碟空間不足");
    expect(label).toHaveValue("dent");
    fireEvent.click(save);
    await screen.findByText("已同步");
    host.request("saved", true);
    expect(closeBlocked()).toBe(false);
  });

  it("FND-04B leaves standalone web under beforeunload protection without a host listener", async () => {
    const host = nativeParent();
    mocks.nativeAppHost = false;
    await editBeforeNavigation();
    host.send({ type: "NATIVEAPP_CLOSE_REQUEST", request_id: "no-bridge" });
    expect(host.postMessage).not.toHaveBeenCalled();
    expect(closeBlocked()).toBe(true);
  });

  it("FND-04A keeps the same close hint through startup, workspace and image loading", async () => {
    let manifestsReady!: () => void;
    let workspaceReady!: () => void;
    let imageReady!: () => void;
    mocks.api.manifests.mockReturnValueOnce(new Promise((resolve) => { manifestsReady = () => resolve({ manifests: [manifest] }); }));
    mocks.api.workspace.mockReturnValueOnce(new Promise((resolve) => { workspaceReady = () => resolve(workspace); }));
    mocks.loadImageUrl.mockReturnValueOnce(new Promise((resolve) => { imageReady = () => resolve("blob:ready"); }));
    render(<App />);
    expect(closeBlocked()).toBe(true);
    const message = "載入中，請稍後再關閉";
    expect(screen.getByText(message)).toBeVisible();
    await act(async () => manifestsReady());
    expect(screen.getByText(message)).toBeVisible();
    await act(async () => workspaceReady());
    expect(screen.getByText(message)).toBeVisible();
    await act(async () => imageReady());
    expect(screen.queryByText(message)).not.toBeInTheDocument();
    expect(closeBlocked()).toBe(false);
  });

  it("FND-04A waits for both image and detail, ignoring a late load from the previous item", async () => {
    let finishFirst!: () => void;
    let finishDetail!: () => void;
    mocks.loadImageUrl.mockReturnValueOnce(new Promise((resolve) => { finishFirst = () => resolve("blob:first"); }));
    mocks.api.detail.mockResolvedValueOnce(opened).mockReturnValueOnce(new Promise((resolve) => {
      finishDetail = () => resolve({ item: itemB, annotation: { shapes: [] } });
    }));
    render(<App />);
    const next = await screen.findByRole("button", { name: "下一張影像" });
    expect(closeBlocked()).toBe(true);
    expect(screen.getByText("載入中，請稍後再關閉")).toBeVisible();
    fireEvent.click(next);
    await waitFor(() => expect(mocks.api.detail).toHaveBeenCalledWith("demo", "img-b", expect.any(AbortSignal)));
    await act(async () => finishFirst());
    expect(closeBlocked()).toBe(true);
    expect(screen.getByText("載入中，請稍後再關閉")).toBeVisible();
    await act(async () => finishDetail());
    expect(screen.queryByText("載入中，請稍後再關閉")).not.toBeInTheDocument();
    expect(closeBlocked()).toBe(false);
  });

  it("FND-04A releases a failed image read without clearing its error", async () => {
    let fail!: () => void;
    mocks.loadImageUrl.mockReturnValueOnce(new Promise((_, reject) => { fail = () => reject(new Error("無法讀取圖檔")); }));
    render(<App />);
    await screen.findByRole("button", { name: "下一張影像" });
    expect(closeBlocked()).toBe(true);
    await act(async () => fail());
    expect(screen.queryByText("載入中，請稍後再關閉")).not.toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("無法讀取圖檔");
    expect(closeBlocked()).toBe(false);
  });

  it("GEO-02A GEO-02B protects drafts from verification, navigation, saves and both close paths", async () => {
    const host = nativeParent();
    keyboardFixture();
    mocks.api.saveAnnotation.mockResolvedValue({ saved: true, revision: savedRevision, shape_count: 1 });
    render(<App />);
    const canvas = await screen.findByLabelText("圖片與標注框") as HTMLCanvasElement;
    vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 40, 30));
    const next = screen.getByRole("button", { name: "下一張影像" });
    const save = screen.getByRole("button", { name: "保存標注" });
    const start = () => {
      fireEvent.click(screen.getByRole("button", { name: "多邊形" }));
      for (const [clientX, clientY] of [[3, 3], [33, 3], [18, 26]]) {
        fireEvent(canvas, Object.assign(new MouseEvent("pointerdown", { bubbles: true, clientX, clientY }), { pointerId: 1 }));
      }
    };
    expect(next).toBeEnabled();
    expect(closeBlocked()).toBe(false);
    start();
    expect(fireEvent.keyDown(canvas, { key: "Enter", shiftKey: true })).toBe(false);
    for (const key of ["p", "n", "s", "ArrowRight", "PageDown"]) fireEvent.keyDown(canvas, { key });
    expect(next).toBeDisabled();
    fireEvent.click(next);
    expect(mocks.api.detail).toHaveBeenCalledTimes(1);
    expect(mocks.api.review).not.toHaveBeenCalled();
    expect(mocks.api.saveClassification).not.toHaveBeenCalled();
    expect(canvas.parentElement!.querySelectorAll(".canvas-polygon-draft circle")).toHaveLength(3);
    host.request("draft", false);
    expect(closeBlocked()).toBe(true);
    expect(screen.getByText(/請先完成.*Esc/)).toBeVisible();
    const cancel = screen.getByRole("button", { name: "取消草稿" });
    cancel.focus();
    fireEvent.keyDown(cancel, { key: "Escape" });
    host.request("clean", true);
    expect(canvas).toHaveFocus();
    expect(closeBlocked()).toBe(false);
    expect(next).toBeEnabled();
    expect(save).toBeDisabled();
    expect(mocks.api.saveAnnotation).not.toHaveBeenCalled();

    // A pending auto-save for an earlier edit must pause, not flush or lose the edit.
    fireEvent.click(screen.getByRole("checkbox", { name: "自動保存" }));
    fireEvent.change(screen.getByLabelText("第 1 個框選類別"), { target: { value: "dent" } });
    expect(save).toBeEnabled();
    start();
    expect(save).toBeDisabled();
    fireEvent.click(save);
    fireEvent.keyDown(canvas, { key: "s", metaKey: true });
    fireEvent.keyDown(canvas, { key: "s", ctrlKey: true });
    await act(async () => new Promise((resolve) => window.setTimeout(resolve, 1050)));
    expect(mocks.api.saveAnnotation).not.toHaveBeenCalled();
    fireEvent.keyDown(canvas, { key: "Escape" });
    expect(screen.getByLabelText("第 1 個框選類別")).toHaveValue("dent");
    host.request("prior-edit", false);
    expect(screen.getByText(/標注尚未儲存，請先/)).toBeVisible();
    fireEvent.keyDown(canvas, { key: "s", metaKey: true });
    await waitFor(() => expect(closeBlocked()).toBe(false));
    expect(mocks.api.saveAnnotation).toHaveBeenCalledTimes(1);
    expect(mocks.api.saveAnnotation.mock.calls[0][2].shapes).toEqual([{ ...draftBox, label: "dent" }]);
    expect(mocks.api.detail).toHaveBeenCalledTimes(1);
    host.request("saved", true);
  });

  it("FND-04B blocks leaving during a pending gesture and releases on cancellation", async () => {
    const host = nativeParent();
    const context = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    onTestFinished(() => context.mockRestore());
    mocks.api.detail.mockResolvedValue({ ...opened, annotation: { imageWidth: 40, imageHeight: 30, shapes: [] } });
    render(<App />);
    const canvas = await screen.findByLabelText("圖片與標注框") as HTMLCanvasElement;
    canvas.setPointerCapture = vi.fn();
    vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 40, 30));
    expect(closeBlocked()).toBe(false);
    fireEvent(canvas, Object.assign(new MouseEvent("pointerdown", { bubbles: true, clientX: 3, clientY: 3, shiftKey: true }), { pointerId: 1 }));
    expect(canvas.setPointerCapture).toHaveBeenCalled();
    host.request("gesture", false);
    expect(closeBlocked()).toBe(true);
    expect(screen.getByText(/請先完成.*Esc/)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "下一張影像" }));
    expect(mocks.api.detail).toHaveBeenCalledTimes(1);
    fireEvent(canvas, Object.assign(new MouseEvent("pointercancel", { bubbles: true }), { pointerId: 1 }));
    host.request("cancelled", true);
    expect(closeBlocked()).toBe(false);
    expect(screen.queryByText(/請先完成.*Esc/)).not.toBeInTheDocument();
    expect(mocks.api.saveAnnotation).not.toHaveBeenCalled();
  });

  it("UI-04A withholds editing until matching pixels arrive and releases a mismatched read", async () => {
    let finish!: () => void;
    const revoke = vi.spyOn(URL, "revokeObjectURL");
    onTestFinished(() => revoke.mockRestore());
    mocks.api.detail.mockResolvedValue(opened);
    mocks.loadVersionedImageUrl.mockReturnValueOnce(new Promise((resolve) => {
      finish = () => resolve({ url: "blob:wrong", imageRevision: "2".repeat(64) });
    })).mockResolvedValueOnce({ url: "blob:correct", imageRevision: opened.image_revision });
    render(<App />);
    await screen.findByRole("button", { name: "下一張影像" });
    expect(screen.queryByLabelText("第 1 個框選類別")).not.toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "分類結果" })).toBeDisabled();
    await act(async () => finish());
    expect(screen.getByRole("alert")).toHaveTextContent("讀取期間影像已變更");
    expect(revoke).toHaveBeenCalledWith("blob:wrong");
    expect(screen.queryByLabelText("圖片與標注框")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "重新載入影像" }));
    expect(await screen.findByLabelText("第 1 個框選類別")).toHaveValue("scratch");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("UI-04A aborts both reads on navigation and discards late bytes and detail after unmount", async () => {
    let finish!: () => void;
    let finishDetail!: () => void;
    const revoke = vi.spyOn(URL, "revokeObjectURL");
    onTestFinished(() => revoke.mockRestore());
    mocks.api.detail.mockReturnValueOnce(new Promise((resolve) => { finishDetail = () => resolve(opened); }))
      .mockResolvedValueOnce({ ...opened, item: itemB });
    mocks.loadVersionedImageUrl.mockReturnValueOnce(new Promise((resolve) => {
      finish = () => resolve({ url: "blob:late-a", imageRevision: opened.image_revision });
    }));
    const { unmount } = render(<App />);
    await waitFor(() => expect(mocks.api.detail).toHaveBeenCalledTimes(1));
    const firstRead = mocks.loadVersionedImageUrl.mock.calls[0][2] as AbortSignal;
    expect(mocks.api.detail.mock.calls[0][2]).toBe(firstRead);
    expect(firstRead.aborted).toBe(false);
    fireEvent.keyDown(document.body, { key: "n" });
    await screen.findByLabelText("第 1 個框選類別");
    expect(firstRead.aborted).toBe(true);
    const secondRead = mocks.api.detail.mock.calls[1][2] as AbortSignal;
    unmount();
    expect(secondRead.aborted).toBe(true);
    await act(async () => { finish(); finishDetail(); });
    expect(revoke).toHaveBeenCalledWith("blob:late-a");
  });

  it("FND-04B finishing a neighbour read never discards a draft or clears a failed write", async () => {
    let finish!: () => void;
    let fail!: () => void;
    mocks.loadImageUrl.mockResolvedValueOnce("blob:current")
      .mockReturnValueOnce(new Promise((resolve) => { finish = () => resolve("blob:late"); }));
    mocks.api.saveAnnotation.mockReturnValueOnce(new Promise((_, reject) => { fail = () => reject(new Error("寫入測試失敗")); }));
    const label = await editBeforeNavigation();
    expect(mocks.loadVersionedImageUrl.mock.calls.map((call) => call[1])).toEqual(["img-a", "img-b"]);
    fireEvent.click(screen.getByRole("button", { name: "保存標注" }));
    expect(closeBlocked()).toBe(true);
    expect(screen.getByText(/正在寫入/)).toBeVisible();
    await act(async () => fail());
    expect(closeBlocked()).toBe(true);
    expect(screen.getByText(/標注尚未儲存，請先/)).toBeVisible();
    await act(async () => finish());
    expect(screen.getByRole("alert")).toHaveTextContent("寫入測試失敗");
    expect(label).toHaveValue("dent");
    expect(closeBlocked()).toBe(true);
    expect(screen.queryByText("載入中，請稍後再關閉")).not.toBeInTheDocument();
  });

  it("FND-04B protects unsubmitted review notes across image loads", async () => {
    const host = nativeParent();
    vi.stubEnv("MODE", "full-workflow");
    mocks.api.detail.mockImplementation(async (_id, item) => ({ ...opened, item: item === "img-a" ? itemA : itemB }));
    render(<App />);
    await screen.findByLabelText("第 1 個框選類別");
    fireEvent.click(within(screen.getByRole("navigation", { name: "工作流程" })).getByRole("button", { name: "審核" }));
    fireEvent.click(screen.getByRole("button", { name: "逐張審核" }));
    fireEvent.change(screen.getByLabelText("審核備註"), { target: { value: "等候確認" } });
    fireEvent.click(screen.getByRole("button", { name: "下一張影像" }));
    await waitFor(() => expect(screen.getByLabelText("審核備註")).toBeEnabled());
    host.request("review-pending", false);
    expect(closeBlocked()).toBe(true);
    expect(screen.getByText(/審核備註尚未提交/)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "上一張影像" }));
    await waitFor(() => expect(screen.getByLabelText("審核備註")).toHaveValue("等候確認"));
    fireEvent.click(screen.getByRole("button", { name: "放棄草稿" }));
    host.request("review-discarded", true);
    expect(closeBlocked()).toBe(false);
  });

  async function editBeforeNavigation() {
    mocks.api.workspace.mockResolvedValue({ ...workspace, labels: ["scratch", "dent", "stain"] });
    mocks.api.detail.mockResolvedValueOnce(opened);
    render(<App />);
    const label = await screen.findByLabelText("第 1 個框選類別");
    fireEvent.change(label, { target: { value: "dent" } });
    fireEvent.click(screen.getByRole("button", { name: "選取第 1 個框選" }));
    return label;
  }

  it("ENH-2b opens the recipe editor from the canvas and protects input focus", async () => {
    layoutFixture();
    mocks.api.detail.mockResolvedValue(opened);
    render(<App />);
    const menu = (await screen.findByText("輔助")).closest("details")!;
    fireEvent.click(menu.querySelector("summary")!);
    fireEvent.click(within(menu).getByRole("button",{name:"影像強化"}));
    expect(screen.getByRole("tab",{name:"設定"})).toHaveAttribute("aria-selected","true");
    const input = await screen.findByLabelText("配方名稱");
    expect(input).toBeVisible();
    fireEvent.keyDown(input,{key:"c"});
    expect(screen.getByRole("button",{name:"切換影像強化"})).toHaveAttribute("aria-pressed","false");
    expect(mocks.api.saveAnnotation).not.toHaveBeenCalled();
  });

  it.each(["renew", "resend"])("pauses saved previews while folder access is %s", async access => {
    layoutFixture();
    mocks.nativeAppHost = true;
    mocks.api.requiresFolderGrant.mockResolvedValue(true);
    mocks.api.workspace.mockResolvedValue({ ...workspace, folder_access: access,
      ...(access === "resend" ? {lv_handoff_id:"scoped"} : {}) });
    const recipe = {schema:1, name:"Legacy", steps:[{op:"gamma", params:{gamma:2}, enabled:true}]};
    mocks.api.enhancements.mockResolvedValue({recipes:[{recipe_id:"old",version:1,recipe}], display_recipe_id:"old"});
    mocks.api.previewEnhancement.mockImplementation(() => new Promise(() => {}));
    render(<App />);
    fireEvent.click(await screen.findByRole("tab",{name:"設定"}));
    fireEvent.click(await screen.findByText("影像強化",{selector:"summary"}));
    expect(await screen.findByDisplayValue("Legacy")).toBeVisible();
    expect(screen.getByText(/恢復強化預覽/)).toBeVisible();
    expect(screen.queryByRole("button",{name:"核對配方輸出"})).toBeNull();
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 250)); });
    expect(mocks.api.previewEnhancement).not.toHaveBeenCalled();
    const renew = screen.queryByRole("button",{name:"重新授權資料夾"});
    if (access === "resend") {
      expect(renew).toBeNull();
      expect(mocks.pickDirectory).not.toHaveBeenCalled();
      return;
    }
    mocks.pickDirectory.mockResolvedValueOnce(null).mockResolvedValueOnce({ grantId:"fresh", displayName:"images" });
    mocks.api.renewFolder.mockResolvedValue({folder_access:"authorized"});
    await userEvent.click(renew!);
    expect(mocks.api.renewFolder).not.toHaveBeenCalled();
    expect(mocks.api.previewEnhancement).not.toHaveBeenCalled();
    await userEvent.click(renew!);
    expect(mocks.api.renewFolder).toHaveBeenCalledWith("demo","fresh");
    expect(await screen.findByRole("button",{name:"核對配方輸出"})).toBeVisible();
    await waitFor(() => expect(mocks.api.previewEnhancement).toHaveBeenCalledTimes(1));
    expect(mocks.api.previewEnhancement.mock.calls[0][3]).toEqual(recipe);
  });

  it("SAM retries only the LV batch without opening a general folder picker", async () => {
    layoutFixture();
    mocks.api.detail.mockResolvedValue(opened);
    mocks.api.workspace.mockResolvedValue({ ...workspace, lv_handoff_id: "cleanlab_exact", folder_access: "resend" });
    mocks.api.samCapabilities
      .mockResolvedValueOnce({ box: false, points: false, mask_prompt: false, reasons: ["失效"] })
      .mockResolvedValue({ box: true, points: true, mask_prompt: false, reasons: [] });
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "SAM 遮罩" }));
    fireEvent.click(await screen.findByRole("button", { name: "重試 LV 授權" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "框提示" })).toBeEnabled());
    expect(screen.queryByText(/重新送出這批影像/)).toBeNull();
    expect(mocks.pickDirectory).not.toHaveBeenCalled();
  });

  it("SAM-03B guards closing, cancels pending prediction and ignores a delayed reply", async () => {
    layoutFixture();
    mocks.api.detail.mockResolvedValue(opened);
    mocks.api.samCapabilities.mockResolvedValue({ box: true, points: false, mask_prompt: false, reasons: [] });
    let resolve!: (value: unknown) => void;
    mocks.api.samPropose.mockReturnValue(new Promise(done => { resolve = done; }));
    mocks.api.samCancel.mockResolvedValue({ cancelled: true });
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "選取第 1 個框選" }));
    fireEvent.click(screen.getByRole("button", { name: "SAM 遮罩" }));
    fireEvent.click(await screen.findByRole("button", { name: "框提示" }));
    await waitFor(() => expect(mocks.api.samPropose).toHaveBeenCalledOnce());
    const payload = mocks.api.samPropose.mock.calls[0][2];
    expect(payload).toMatchObject({ revision: initialRevision, roi_xyxy: [2, 2, 20, 20], points: [] });
    expect(closeBlocked()).toBe(true);
    fireEvent.keyDown(window, { key: "n" });
    expect(mocks.api.detail).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(mocks.api.samCancel).toHaveBeenCalledExactlyOnceWith("demo", "img-a", payload.request_id);
    await act(async () => resolve({ ...payload, proposal_id: "stale" }));
    expect(screen.queryByText("候選預覽")).toBeNull();
    expect(closeBlocked()).toBe(false);
    expect(mocks.api.saveAnnotation).not.toHaveBeenCalled();
    expect(screen.getByLabelText("第 1 個框選類別")).toHaveValue("scratch");
  });

  async function openWorkState(state = "labeled", readOnly = false) {
    const row = { ...itemA, work_state: state, work_reason: state === "excluded" ? "defocus" : "" };
    mocks.api.workspace.mockResolvedValue({ ...workspace, labels: ["scratch", "dent"], items: [row, { ...itemB, work_state: "unlabeled" }] });
    mocks.api.detail.mockResolvedValue({ ...opened, item: row, work_revision: initialRevision,
      annotation_read_only_reason: readOnly ? "損毀" : undefined,
      annotation: { shapes: ["unlabeled", "negative"].includes(state) ? [] : [draftBox] } });
    render(<App />);
    const panel = within(await screen.findByRole("group", { name: "工作狀態" }));
    return panel;
  }

  const verifyKey = { key: "Enter", shiftKey: true };
  const verifiedA = { item_id: "img-a", status: "approved", comment: "", work_state: "verified",
    review_negative: false, work_revision: savedRevision };

  it("REV-03A waits for one response then opens the captured successor only once", async () => {
    const panel = await openWorkState();
    let resolve!: (result: typeof verifiedA) => void;
    mocks.api.decide.mockReturnValueOnce(new Promise(done => { resolve = done; }));
    fireEvent.click(panel.getByText("更多判定"));
    fireEvent.keyDown(panel.getByLabelText("判定原因"), verifyKey);
    fireEvent.keyDown(document.body, { ...verifyKey, repeat: true });
    expect(mocks.api.decide).not.toHaveBeenCalled();
    fireEvent.keyDown(document.body, verifyKey);
    fireEvent.keyDown(document.body, verifyKey);
    expect(mocks.api.decide).toHaveBeenCalledExactlyOnceWith("demo", "img-a", "verify", initialRevision, "");
    expect(mocks.api.detail).toHaveBeenCalledTimes(1);
    mocks.api.detail.mockResolvedValueOnce({ ...opened, item: itemB, annotation: { shapes: [] } });
    await act(async () => resolve(verifiedA));
    await waitFor(() => expect(mocks.api.detail).toHaveBeenLastCalledWith("demo", "img-b", expect.any(AbortSignal)));
    expect(mocks.api.detail).toHaveBeenCalledTimes(2);
  });

  it("REV-03A verifies the last filtered negative without wrapping", async () => {
    const panel = await openWorkState("negative");
    mocks.api.decide.mockResolvedValueOnce({ ...verifiedA, review_negative: true });
    fireEvent.change(screen.getByLabelText("影像篩選"), { target: { value: "negative" } });
    fireEvent.keyDown(document.body, verifyKey);
    await panel.findByText("已驗證");
    expect(mocks.api.detail).toHaveBeenCalledTimes(1);
    expect(mocks.api.decide).toHaveBeenCalledTimes(1);
  });

  it("REV-03B stays on the same image after a delayed rejection", async () => {
    const panel = await openWorkState();
    let reject!: (reason: Error) => void;
    mocks.api.decide.mockReturnValueOnce(new Promise((_, fail) => { reject = fail; }));
    fireEvent.keyDown(document.body, verifyKey);
    expect(mocks.api.decide).toHaveBeenCalledTimes(1);
    await act(async () => reject(new Error("offline")));
    expect(await screen.findByRole("alert")).toHaveTextContent(/重試.*offline/);
    expect(panel.getByText("已標註")).toBeVisible();
    expect(mocks.api.detail).toHaveBeenCalledTimes(1);
  });

  it("REV-02A REV-03B keeps the typed reason and current image on a decision conflict", async () => {
    mocks.api.decide.mockRejectedValueOnce(Object.assign(new Error("version"), { status: 409 }));
    const panel = await openWorkState();
    expect(panel.getByText("已標註")).toBeVisible();
    expect(panel.queryByRole("button", { name: "確認正常" })).toBeNull();
    fireEvent.click(panel.getByText("更多判定"));
    const reason = panel.getByLabelText("判定原因");
    const exclude = panel.getByRole("button", { name: "排除影像" });
    expect(exclude).toBeDisabled();
    fireEvent.change(reason, { target: { value: "blur" } });
    fireEvent.click(exclude);
    expect(await screen.findByRole("alert")).toHaveTextContent(/已變更.*保留.*重新載入/);
    expect(reason).toHaveValue("blur");
    expect(mocks.api.decide).toHaveBeenCalledExactlyOnceWith("demo", "img-a", "exclude", initialRevision, "blur");
    expect(mocks.api.detail).toHaveBeenCalledTimes(1);
    expect(closeBlocked()).toBe(true);
    expect(panel.getByText("已標註")).toBeVisible();
    fireEvent.click(panel.getByRole("button", { name: "放棄原因草稿" }));
    expect(closeBlocked()).toBe(false);
  });

  it("REV-01B updates the state, filter and revision after confirming and verifying an empty image", async () => {
    mocks.api.decide.mockResolvedValueOnce({ item_id: "img-a", work_revision: savedRevision, status: "pending",
      work_state: "negative", comment: "", review_negative: true }).mockResolvedValueOnce({
      item_id: "img-a", work_revision: "c".repeat(64), status: "approved", work_state: "verified", comment: "", review_negative: true });
    const panel = await openWorkState("unlabeled");
    expect(panel.queryByRole("button", { name: "核驗" })).toBeNull();
    fireEvent.click(panel.getByRole("button", { name: "確認正常" }));
    await panel.findByText("已確認正常");
    fireEvent.click(panel.getByRole("button", { name: "核驗" }));
    await panel.findByText("已驗證");
    expect(mocks.api.decide).toHaveBeenLastCalledWith("demo", "img-a", "verify", savedRevision, "");
    expect(screen.getByLabelText("影像篩選").querySelector('[value="verified"]')).toBeTruthy();
    expect(mocks.api.detail).toHaveBeenCalledTimes(1);
  });

  it("REV-02B shows the exclusion reason and only allows reset", async () => {
    const panel = await openWorkState("excluded");
    expect(panel.getByText("defocus")).toBeVisible();
    expect(panel.getAllByRole("button")).toHaveLength(1);
    expect(panel.getByRole("button", { name: "重設判定" })).toBeEnabled();
  });

  it.each([false, true])("REV-03B disallows decisions while dirty or read-only (%s)", async readOnly => {
    const panel = await openWorkState("labeled", readOnly);
    if (!readOnly) fireEvent.change(screen.getByLabelText("第 1 個框選類別"), { target: { value: "dent" } });
    const verify = panel.getByRole("button", { name: "核驗" });
    expect(verify).toBeDisabled();
    fireEvent.keyDown(document.body, verifyKey);
    fireEvent.click(verify);
    expect(mocks.api.decide).not.toHaveBeenCalled();
    expect(mocks.api.detail).toHaveBeenCalledTimes(1);
  });

  it.each([409, 413])("MSK-03B keeps a mask draft on save error %s without advancing", async status => {
    const spy = vi.spyOn(canvasModule, "AnnotationCanvas");
    onTestFinished(() => spy.mockRestore());
    const mask = { label: "dent", shape_type: "mask", points: [[7, 6], [11, 9]], mask: "iVBORw0KGgoAAAANSUhEUgAAAAUAAAAECAAAAABjWKqcAAAAGklEQVR4nGNkZGD4z8DE8J+BgYGJgZEBChgBJGoCB2w3nsIAAAAASUVORK5CYII=" };
    mocks.api.saveAnnotation.mockRejectedValueOnce(Object.assign(new Error("Request rejected"), { status }));
    mocks.api.detail.mockResolvedValue({ ...external, annotation: { shapes: [{ ...mask, mask: "changed" }] } });
    await editBeforeNavigation();
    act(() => spy.mock.lastCall![0].onChange({ shapes: [mask] }));
    fireEvent.click(screen.getByRole("button", { name: "下一張影像" }));
    const alert = (await screen.findByText(status === 409 ? /已在外部變更/ : /10 MiB/)).closest('[role="alert"]');
    expect(alert).toHaveTextContent("保留草稿");
    if (status === 409) {
      fireEvent.click(screen.getByRole("button", { name: "檢視差異" }));
      const dialog = within(await screen.findByRole("dialog"));
      expect(await dialog.findByText(/遮罩圖檔/)).toBeVisible();
      expect(dialog.queryByText(/iVBOR/)).toBeNull();
      fireEvent.click(dialog.getByRole("button", { name: "保留草稿" }));
    }
    expect(spy.mock.lastCall![0].annotation.shapes).toEqual([mask]);
    expect(mocks.api.detail.mock.calls.every(args => args[1] === "img-a")).toBe(true);
    expect(mocks.api.saveAnnotation).toHaveBeenCalledExactlyOnceWith("demo", "img-a", { shapes: [mask] }, initialRevision);
    expect(screen.getByText("尚未儲存")).toBeVisible();
    expect(closeBlocked()).toBe(true);
  });

  it("FND-03A compares same-count changes and preserves selection until explicit discard", async () => {
    mocks.api.saveAnnotation.mockRejectedValueOnce(Object.assign(new Error("衝突"), { status: 409 }))
      .mockResolvedValue({ saved: true, shape_count: 1, revision: "c".repeat(64) });
    mocks.api.detail.mockResolvedValue(external);
    const label = await editBeforeNavigation();
    fireEvent.click(screen.getByRole("button", { name: "下一張影像" }));
    const compare = await screen.findByRole("button", { name: "檢視差異" });
    fireEvent.click(compare);
    const dialog = within(await screen.findByRole("dialog"));
    expect(await dialog.findByText(/dent/)).toBeVisible();
    expect(dialog.getByText(/stain/)).toBeVisible();
    expect(dialog.getByText(/\[\[3,3\],\[21,21\]\]/)).toBeVisible();
    fireEvent.click(dialog.getByRole("button", { name: "重新載入" }));
    fireEvent.click(dialog.getByRole("button", { name: "保留草稿" }));
    expect(label).toHaveValue("dent");
    expect(screen.getByRole("button", { name: "選取第 1 個框選" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByText("尚未儲存")).toBeVisible();
    expect(window.dispatchEvent(new Event("beforeunload", { cancelable: true }))).toBe(false);
    fireEvent.click(compare);
    fireEvent.click(await screen.findByRole("button", { name: "重新載入" }));
    fireEvent.click(screen.getByRole("button", { name: "確認放棄草稿並重新載入" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(screen.getByLabelText("第 1 個框選類別")).toHaveValue("stain");
    expect(screen.getByText("已同步")).toBeVisible();
    expect(mocks.api.saveAnnotation).toHaveBeenCalledTimes(1);
    fireEvent.change(screen.getByLabelText("第 1 個框選類別"), { target: { value: "dent" } });
    fireEvent.click(screen.getByRole("button", { name: "保存標注" }));
    await screen.findByText("已同步");
    expect(mocks.api.saveAnnotation).toHaveBeenLastCalledWith("demo", "img-a", expect.anything(), savedRevision);
  });

  it("FND-03A retains the draft on image read failure and a second external change", async () => {
    mocks.api.saveAnnotation.mockRejectedValue(Object.assign(new Error("衝突"), { status: 409 }));
    const replaced = { ...external, image_revision: "2".repeat(64) };
    mocks.api.detail.mockResolvedValue(replaced);
    const label = await editBeforeNavigation();
    fireEvent.click(screen.getByRole("button", { name: "保存標注" }));
    fireEvent.click(await screen.findByRole("button", { name: "檢視差異" }));
    const dialog = within(await screen.findByRole("dialog"));
    expect(await dialog.findByText(/原圖已變更/)).toBeVisible();
    const confirmReload = async () => {
      fireEvent.click(await dialog.findByRole("button", { name: "重新載入" }));
      fireEvent.click(dialog.getByRole("button", { name: "確認放棄草稿並重新載入" }));
    };
    mocks.loadImageUrl.mockRejectedValueOnce(new Error("無法讀取影像"));
    await confirmReload();
    expect(await dialog.findByText(/無法讀取影像/)).toBeVisible();
    expect(label).toHaveValue("dent");
    mocks.api.detail.mockResolvedValue({ ...replaced, revision: "c".repeat(64) });
    await confirmReload();
    expect(await dialog.findByText(/再次變更/)).toBeVisible();
    fireEvent.click(dialog.getByRole("button", { name: "保留草稿" }));
    expect(label).toHaveValue("dent");
    expect(screen.getByText("尚未儲存")).toBeVisible();
    expect(mocks.api.saveAnnotation).toHaveBeenCalledTimes(1);
  });

  const sampleB={source:{kind:"unlabeled"},matches:[{item_id:itemB.item_id,reason:"尚未標註",evidence:{}}],unavailable:[],total:1};
  async function applySample(){
    mocks.api.predictionRuns.mockResolvedValue({runs:[]});
    fireEvent.click(await screen.findByText("樣本佇列"));
    fireEvent.change(screen.getByLabelText("佇列類型"),{target:{value:"unlabeled"}});
    fireEvent.click(screen.getByText("套用佇列"));
  }
  it("QUE-04A preserves a failed draft during a late result and restores score settings on exit",async()=>{
    mocks.api.confidencePreferences.mockResolvedValue({mode:"range",rangeMin:33,rangeMax:64,threshold:50,sortLowest:true,percentile:20});
    mocks.api.saveAnnotation.mockRejectedValueOnce(new Error("寫入失敗"));
    let resolve!:(v:typeof sampleB)=>void;
    mocks.api.sampleQueue.mockImplementation(()=>new Promise(r=>{resolve=r;}));
    const label=await editBeforeNavigation();
    await applySample();
    fireEvent.click(screen.getByRole("button",{name:"保存標注"}));
    await screen.findByRole("alert");
    await act(async()=>resolve(sampleB));
    expect(screen.getByText("篩選之外")).toBeVisible();
    expect(screen.getByText("1 張符合條件")).toBeVisible();
    expect(label).toHaveValue("dent");
    expect(mocks.api.saveAnnotation).toHaveBeenCalledTimes(1);
    expect(mocks.api.detail).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByText("退出佇列"));
    expect(screen.getByLabelText("物件模型分數")).toHaveValue("range");
    expect(screen.getByText("0 張符合條件")).toBeVisible();
    expect(mocks.api.saveConfidencePreferences).not.toHaveBeenCalled();
  });
  it("QUE-04A navigates to first match, ignores an older query and filters the same list",async()=>{
    mocks.api.detail.mockImplementation(async (_:string,id:string)=>id===itemA.item_id?opened:{item:itemB,annotation:{shapes:[]}});
    let resolve!:(v:typeof sampleB)=>void;
    mocks.api.sampleQueue.mockImplementationOnce(()=>new Promise(r=>{resolve=r;})).mockResolvedValueOnce(sampleB);
    render(<App/>);
    await screen.findByLabelText("第 1 個框選類別");
    await applySample();
    fireEvent.click(screen.getByText("套用佇列"));
    await waitFor(()=>expect(mocks.api.detail).toHaveBeenLastCalledWith("demo","img-b",expect.any(AbortSignal)));
    await act(async()=>resolve({...sampleB,matches:[],total:0}));
    expect(screen.getByText("1 張符合條件")).toBeVisible();
    fireEvent.change(screen.getByLabelText("搜尋影像名稱或資料夾"),{target:{value:"panel-a"}});
    expect(screen.getByText("0 張符合條件")).toBeVisible();
    expect(screen.getByText("篩選之外")).toBeVisible();
  });

  it("QUE-04A keeps a match on its ranked page and moves across the boundary with N",async()=>{
    const rest=Array.from({length:20},(_,i)=>({...itemB,item_id:"b"+i,name:"row"+i+".png"}));
    const items=[itemA,...rest];
    mocks.api.workspace.mockResolvedValue({...workspace,items,total:items.length});
    mocks.api.detail.mockImplementation(async (_:string,id:string)=>id===itemA.item_id?opened:
      {item:items.find(i=>i.item_id===id),annotation:{shapes:[]},revision:initialRevision});
    const ranked=[...rest.slice(1).reverse(),itemA,rest[0]];
    mocks.api.sampleQueue.mockResolvedValue({...sampleB,total:21,matches:ranked.map(i=>({...sampleB.matches[0],item_id:i.item_id}))});
    render(<App/>);
    await screen.findByLabelText("第 1 個框選類別");
    await applySample();
    expect(await screen.findByText("20 / 21")).toBeVisible();
    fireEvent.keyDown(document.body,{key:"n"});
    expect(await screen.findByText("21 / 21")).toBeVisible();
    expect(screen.getByText("2 / 2")).toBeVisible();
    expect(mocks.api.detail).toHaveBeenLastCalledWith("demo","b0",expect.any(AbortSignal));
  });

  it("FND-03B pauses automatic saves after failed navigation and advances once on manual retry", async () => {
    localStorage.setItem("annotation-auto-save", "true");
    mocks.api.saveAnnotation.mockRejectedValueOnce(Object.assign(new Error("磁碟寫入失敗"), { status: 500 }))
      .mockResolvedValue({ saved: true, shape_count: 1, revision: savedRevision });
    mocks.api.detail.mockResolvedValue({ item: itemB, annotation: { shapes: [] }, revision: "c".repeat(64) });
    const label = await editBeforeNavigation();
    const next = screen.getByRole("button", { name: "下一張影像" });
    fireEvent.click(next);
    expect(await screen.findByRole("alert")).toHaveTextContent("磁碟寫入失敗");
    await act(async () => new Promise<void>((resolve) => window.setTimeout(resolve, 1150)));
    expect(mocks.api.saveAnnotation).toHaveBeenCalledTimes(1);
    expect(label).toHaveValue("dent");
    expect(screen.getByText("尚未儲存")).toBeVisible();
    fireEvent.click(next);
    fireEvent.click(next);
    await waitFor(() => expect(mocks.api.detail).toHaveBeenCalledWith("demo", "img-b", expect.any(AbortSignal)));
    expect(mocks.api.detail).toHaveBeenCalledTimes(2);
    expect(mocks.api.saveAnnotation).toHaveBeenCalledTimes(2);
    expect(mocks.api.saveAnnotation.mock.calls[0]).toEqual(mocks.api.saveAnnotation.mock.calls[1]);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("FND-03B stays on the image if a queued canvas update lands during navigation", async () => {
    const Canvas = canvasModule.AnnotationCanvas;
    let finishEdit!: () => void;
    const spy = vi.spyOn(canvasModule, "AnnotationCanvas").mockImplementation((props) => {
      finishEdit = () => props.onChange({ shapes: [{ ...draftBox, label: "stain" }] });
      return <Canvas {...props} />;
    });
    onTestFinished(() => spy.mockRestore());
    let finishSave!: () => void;
    mocks.api.saveAnnotation.mockReturnValueOnce(new Promise((resolve) => {
      finishSave = () => resolve({ saved: true, shape_count: 1, revision: savedRevision });
    })).mockResolvedValue({ saved: true, shape_count: 1, revision: "c".repeat(64) });
    mocks.api.detail.mockResolvedValue({ item: itemB, annotation: { shapes: [] }, revision: "d".repeat(64) });
    await editBeforeNavigation();
    const next = screen.getByRole("button", { name: "下一張影像" });
    const queued = finishEdit;
    fireEvent.click(next);
    act(queued);
    await act(async () => finishSave());
    expect(screen.getByText("尚未儲存")).toBeVisible();
    expect(mocks.api.detail).toHaveBeenCalledTimes(1);
    fireEvent.click(next);
    await waitFor(() => expect(mocks.api.detail).toHaveBeenCalledWith("demo", "img-b", expect.any(AbortSignal)));
    expect(mocks.api.saveAnnotation).toHaveBeenLastCalledWith("demo", "img-a",
      { shapes: [{ ...draftBox, label: "stain" }] }, savedRevision);
  });

  it("FND-03C keeps the next edit dirty and saves it against the returned revision", async () => {
    const rectangle = { label: "scratch", shape_type: "rectangle", points: [[2, 2], [20, 20]] };
    mocks.api.workspace.mockResolvedValue({ ...workspace, labels: ["scratch", "dent", "stain"] });
    mocks.api.detail.mockResolvedValue({ item: itemA, annotation: { shapes: [rectangle] }, revision: initialRevision });
    let finish!: () => void;
    mocks.api.saveAnnotation.mockReturnValueOnce(new Promise((resolve) => {
      finish = () => resolve({ saved: true, shape_count: 1, revision: savedRevision });
    })).mockResolvedValue({ saved: true, shape_count: 1, revision: "c".repeat(64) });
    render(<App />);
    const label = await screen.findByLabelText("第 1 個框選類別");
    const save = screen.getByRole("button", { name: "保存標注" });
    fireEvent.change(label, { target: { value: "dent" } });
    fireEvent.click(save);
    expect(mocks.api.saveAnnotation).toHaveBeenCalledWith("demo", "img-a",
      { shapes: [{ ...rectangle, label: "dent" }] }, initialRevision);
    expect(label).toBeEnabled();
    expect(save).toBeDisabled();
    fireEvent.change(label, { target: { value: "stain" } });
    await act(async () => finish());
    expect(label).toHaveValue("stain");
    expect(screen.getByText("尚未儲存")).toBeVisible();
    expect(screen.queryByText("標注已保存")).not.toBeInTheDocument();
    expect(window.dispatchEvent(new Event("beforeunload", { cancelable: true }))).toBe(false);
    fireEvent.click(save);
    expect(await screen.findByText("標注已保存")).toBeVisible();
    expect(mocks.api.saveAnnotation).toHaveBeenLastCalledWith("demo", "img-a",
      { shapes: [{ ...rectangle, label: "stain" }] }, savedRevision);
    expect(mocks.api.saveAnnotation).toHaveBeenCalledTimes(2);
    expect(window.dispatchEvent(new Event("beforeunload", { cancelable: true }))).toBe(true);
  });

  it.each(["image", "dataset", "failure", "saving"])("FND-03C ignores a late save after a queue handoff (%s)", async (scenario) => {
    // Simulate a source handoff initiated earlier, outside the normal button navigation guard.
    let open!: (manifestId: string, itemId: string) => void;
    const queue = vi.spyOn(assetQueue, "UnifiedAssetQueue").mockImplementation(({ onOpenImage }) => {
      open = onOpenImage;
      return <></>;
    });
    onTestFinished(() => queue.mockRestore());
    const nextManifest = scenario === "image" ? "demo" : "other";
    const nextItem = scenario === "image" ? "img-b" : "img-a";
    const other = { ...itemB, item_id: nextItem };
    mocks.api.manifests.mockResolvedValue({ manifests: [manifest, { ...manifest, manifest_id: "other", name: "Other" }] });
    mocks.api.workspace.mockImplementation(async (id: string) => ({
      ...workspace, manifest_id: id, labels: ["scratch", "dent", "stain"], items: id === "demo" ? [itemA, itemB] : [other],
    }));
    mocks.api.detail.mockImplementation(async (id: string, itemId: string) => {
      const first = id === "demo" && itemId === "img-a";
      return { item: first ? itemA : other, revision: initialRevision, annotation: {
        shapes: [{ label: first ? "scratch" : "stain", shape_type: "rectangle", points: [[1, 2], [10, 12]] }],
      } };
    });
    let finish!: () => void;
    mocks.api.saveAnnotation.mockReturnValueOnce(new Promise((resolve, reject) => {
      finish = () => scenario === "failure" ? reject(new Error("舊圖片保存失敗"))
        : resolve({ saved: true, shape_count: 1, revision: savedRevision });
    })).mockResolvedValue({ saved: true, shape_count: 1, revision: "c".repeat(64) });
    render(<App />);
    await screen.findByLabelText("第 1 個框選類別");
    const nav = within(screen.getByRole("navigation", { name: "工作流程" }));
    fireEvent.click(nav.getByRole("button", { name: "資料集" }));
    fireEvent.click(screen.getByRole("button", { name: "統一標注佇列" }));
    fireEvent.click(nav.getByRole("button", { name: "標注工作台" }));
    fireEvent.change(await screen.findByLabelText("第 1 個框選類別"), { target: { value: "dent" } });
    fireEvent.click(screen.getByRole("button", { name: "保存標注" }));
    expect(mocks.api.saveAnnotation).toHaveBeenCalledTimes(1);
    await act(async () => open(nextManifest, nextItem));
    const label = await screen.findByLabelText("第 1 個框選類別");
    expect(label).toHaveValue("stain");
    expect(screen.getByText("已同步")).toBeVisible();
    const save = screen.getByRole("button", { name: "保存標注" });
    let finishNext!: () => void;
    if (scenario === "saving") {
      mocks.api.saveAnnotation.mockReturnValueOnce(new Promise((resolve) => {
        finishNext = () => resolve({ saved: true, shape_count: 1, revision: "c".repeat(64) });
      }));
      fireEvent.change(label, { target: { value: "scratch" } });
      fireEvent.click(save);
      expect(mocks.api.saveAnnotation).toHaveBeenCalledTimes(2);
    }
    await act(async () => finish());
    expect(screen.queryByText("標注已保存")).not.toBeInTheDocument();
    expect(screen.queryByText(/舊圖片保存失敗/)).not.toBeInTheDocument();
    if (scenario === "saving") {
      expect(screen.getByText("保存中…")).toBeVisible();
      expect(save).toBeDisabled();
      expect(label).toHaveValue("scratch");
      await act(async () => finishNext());
    } else {
      expect(label).toHaveValue("stain");
      expect(screen.getByText("已同步")).toBeVisible();
      fireEvent.change(label, { target: { value: "scratch" } });
      fireEvent.click(save);
    }
    expect(await screen.findByText("標注已保存")).toBeVisible();
    expect(mocks.api.saveAnnotation).toHaveBeenLastCalledWith(nextManifest, nextItem, expect.objectContaining({
      shapes: [expect.objectContaining({ label: "scratch" })],
    }), initialRevision);
  });

  const mixedShapes = [
    { label: "scratch", shape_type: "rectangle", points: [[1, 2], [6, 10]] },
    { label: "region", shape_type: "polygon", points: [[11, 1], [16, 1], [16, 8]], score: 0.6 },
    { label: "legacy", shape_type: "vendor_curve", points: [[11, 1], [15, 5]] },
    { label: "dent", shape_type: "rectangle", points: [[22, 3], [30, 3], [30, 12], [22, 12]] },
  ];

  async function openMixedHandoff(overrides: { annotation_read_only_reason?: string; revision?: string } = {}) {
    const context = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    onTestFinished(() => context.mockRestore());
    const annotation = { imagePath: "panel-a.png", imageWidth: 40, imageHeight: 30, shapes: mixedShapes };
    mocks.api.detail.mockResolvedValue({ ...opened, annotation, ...overrides });
    mocks.api.saveAnnotation.mockResolvedValue({ saved: true, shape_count: 4, revision: savedRevision });
    mocks.api.prepareSegmentationHandoff.mockResolvedValue({ task_id: "ticket-b", annotation });
    mocks.api.segmentationHandoffImage.mockResolvedValue(new Blob(["image"], { type: "image/png" }));
    mocks.openSegmentation.mockResolvedValue(undefined);
    const host = nativeParent();
    render(<App />);
    const canvas = await screen.findByLabelText("圖片與標注框");
    host.send({ type: "NATIVEAPP_SEGMENTATION_CAPABILITIES", available: true });
    const b = await screen.findByRole("button", { name: "選取第 2 個多邊形" });
    async function menu() {
      fireEvent.click(screen.getByRole("button", { name: "工具" }));
      return screen.findByRole("menuitem", { name: "送到 Segmentation" });
    }
    return { canvas, b, menu, annotation };
  }

  it("keeps the selected rectangle when switching from unavailable inline SAM to Segmentation", async () => {
    mocks.api.samCapabilities.mockRejectedValueOnce(new Error("請在 NativeApp 授權影像資料夾後再試。"));
    await openMixedHandoff();
    fireEvent.click(screen.getByRole("button", {name:"選取第 1 個框選"}));
    fireEvent.click(screen.getByRole("button", {name:"SAM 遮罩"}));
    const useExternal = await screen.findByRole("button", {name:"改用 ↗ Segmentation"});
    expect(mocks.openSegmentation).not.toHaveBeenCalled();
    fireEvent.click(useExternal);
    await waitFor(() => expect(mocks.openSegmentation).toHaveBeenCalledOnce());
    expect(mocks.api.prepareSegmentationHandoff).toHaveBeenCalledExactlyOnceWith("demo", "img-a", 0, initialRevision);
    expect(mocks.api.saveAnnotation).not.toHaveBeenCalled();
  });

  it("Studio sends exactly the selected polygon through the existing native SAM handoff", async () => {
    const { b } = await openMixedHandoff();
    fireEvent.click(b);
    const handoff = screen.getByRole("button", { name: "↗ Segmentation" });
    expect(handoff).toBeEnabled();
    fireEvent.click(handoff);
    await waitFor(() => expect(mocks.openSegmentation).toHaveBeenCalledTimes(1));
    expect(mocks.api.prepareSegmentationHandoff).toHaveBeenCalledExactlyOnceWith("demo", "img-a", 1, initialRevision);
  });

  describe("BAT-04A copy within a workspace", () => {
    const source = { ...opened, annotation: { shapes: [mixedShapes[0], mixedShapes[1], { ...mixedShapes[0], shape_type: "mask" }] } };
    const other = { ...manifest, manifest_id: "other", name: "Other folder" };
    const status = () => screen.queryByLabelText("跨圖剪貼內容");
    const copy = () => fireEvent.click(screen.getByRole("button", { name: "複製選取物件" }));
    async function openSource() {
      mocks.api.manifests.mockResolvedValue({ manifests: [manifest, other] });
      mocks.api.workspace.mockImplementation(async (id: string) => ({ ...workspace, manifest_id: id, manifest_name: id }));
      mocks.api.detail.mockImplementation(async (_id: string, image: string) =>
        image === itemB.item_id ? { item: itemB, annotation: { shapes: [] }, revision: savedRevision } : source);
      const view = render(<App />);
      fireEvent.click(await screen.findByLabelText("勾選第 2 個物件"));
      fireEvent.click(screen.getByLabelText("勾選第 1 個物件"));
      return view;
    }

    it("retains a copy on a blank neighbour but clears it when switching folders, including switching back", async () => {
      await openSource();
      copy();
      expect(status()).toHaveTextContent("已複製 2 個");
      expect(status()).toHaveTextContent("40 × 30");
      fireEvent.click(screen.getByRole("button", { name: "下一張影像" }));
      await screen.findByText("在畫布上拖曳新增矩形。");
      expect(status()).toHaveTextContent("已複製 2 個");
      for (const id of ["other", "demo"]) {
        fireEvent.change(screen.getByRole("combobox", { name: "目前資料集" }), { target: { value: id } });
        await waitFor(() => expect(mocks.api.detail).toHaveBeenLastCalledWith(id, id === "other" ? "img-a" : "img-b", expect.any(AbortSignal)));
        await screen.findByLabelText("圖片與標注框");
        expect(status()).toBeNull();
      }
      expect(mocks.api.saveAnnotation).not.toHaveBeenCalled();
    });

    it("copies the dirty selection without saving and stays on source after a failed navigation save", async () => {
      const copied = vi.spyOn(batchEditing, "copyVectors");
      onTestFinished(() => copied.mockRestore());
      mocks.api.saveAnnotation.mockRejectedValueOnce(new Error("測試寫入失敗"));
      await openSource();
      fireEvent.keyDown(screen.getByLabelText("圖片與標注框"), { key: "ArrowRight" });
      copy();
      expect(copied.mock.results[0].value.snapshot.shapes).toEqual([
        { label: "scratch", shape_type: "rectangle", points: [[2, 2], [7, 10]] },
        { label: "region", shape_type: "polygon", points: [[12, 1], [17, 1], [17, 8]] },
      ]);
      expect(mocks.api.saveAnnotation).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: "下一張影像" }));
      expect(await screen.findByRole("alert")).toHaveTextContent(/切換圖片前無法保存.*測試寫入失敗/);
      expect(mocks.api.detail).toHaveBeenCalledTimes(1);
      expect(mocks.api.saveAnnotation).toHaveBeenCalledExactlyOnceWith("demo", "img-a",
        expect.objectContaining({ shapes: [expect.objectContaining({ points: [[2, 2], [7, 10]] }),
          expect.objectContaining({ points: [[12, 1], [17, 1], [17, 8]] }), source.annotation.shapes[2]] }), initialRevision);
      expect(status()).toHaveTextContent("已複製 2 個");
      expect(screen.getByLabelText("已選物件數量")).toHaveTextContent("已選 2 / 3");
      expect(screen.getByText("尚未儲存")).toBeVisible();
      expect(screen.getByRole("button", { name: "復原" })).toBeEnabled();
    });

    it.each([false, true])("BAT-04C clears a prior copy on a mask selection (mixed %s)", async mixed => {
      const spy = vi.spyOn(canvasModule, "AnnotationCanvas");
      onTestFinished(() => spy.mockRestore());
      await openSource();
      copy();
      expect(status()).toHaveTextContent("已複製 2 個");
      // Mask editing arrives later. Simulate its selection report at the existing canvas boundary.
      const rows = screen.getByLabelText("標注物件清單").children;
      const a = rows[0].getAttribute("data-shape-id")!;
      const mask = rows[2].getAttribute("data-shape-id")!;
      act(() => spy.mock.lastCall![0].onSelectionChange?.({ id: mask, ids: new Set(mixed ? [a, mask] : [mask]), canHandoff: false }));
      copy();
      expect(screen.getByRole("alert")).toHaveTextContent("遮罩");
      expect(status()).toBeNull();
      expect(mocks.api.saveAnnotation).not.toHaveBeenCalled();
      expect(screen.getByRole("button", { name: "復原" })).toBeDisabled();
    });

    it("does not retain a snapshot after closing and reopening the app", async () => {
      const view = await openSource();
      copy();
      expect(status()).toBeVisible();
      view.unmount();
      await openSource();
      expect(status()).toBeNull();
    });
  });

  it.each([1, 3])("BAT-01A blocks multi-object handoff and layer changes, then sends only B at current index %i", async (index) => {
    const { canvas, b, menu, annotation } = await openMixedHandoff();
    const list = screen.getByLabelText("標注物件清單");
    const order = () => Array.from(list.children, (row) => row.getAttribute("data-shape-id"));
    const before = order();
    const [aId, bId, cId, dId] = before;
    const checkA = screen.getByLabelText("勾選第 1 個物件");
    fireEvent.click(checkA);
    fireEvent.click(b, { shiftKey: true });
    expect(screen.getByLabelText("已選物件數量")).toHaveTextContent("已選 2 / 4");
    fireEvent.click(screen.getByText("輔助"));
    for (const [name, key] of [["移到最底層", "["], ["移到最上層", "]"]]) {
      const button = screen.getByRole("button", { name });
      expect(button).toBeDisabled();
      expect(button).toHaveAccessibleDescription(/單選|多選/);
      fireEvent.click(button);
      fireEvent.keyDown(canvas, { key, ctrlKey: true });
    }
    fireEvent.click(screen.getByText("輔助"));
    const blocked = await menu();
    expect(blocked).toBeDisabled();
    expect(blocked).toHaveAccessibleDescription(/多個物件/);
    fireEvent.click(blocked);
    fireEvent.keyDown(blocked, { key: "Escape" });
    expect(order()).toEqual(before);
    expect(screen.getByRole("button", { name: "保存標注" })).toBeDisabled();
    expect(mocks.api.saveAnnotation).not.toHaveBeenCalled();
    expect(mocks.api.prepareSegmentationHandoff).not.toHaveBeenCalled();
    expect(mocks.openSegmentation).not.toHaveBeenCalled();

    fireEvent.click(checkA);
    expect(b).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByLabelText("已選物件數量")).toHaveTextContent("已選 1 / 4");
    if (index === 3) fireEvent.keyDown(canvas, { key: "]", ctrlKey: true });
    expect(order()).toEqual(index === 3 ? [aId, dId, cId, bId] : before);
    const enabled = await menu();
    expect(enabled).toBeEnabled();
    fireEvent.click(enabled);
    await waitFor(() => expect(mocks.openSegmentation).toHaveBeenCalledTimes(1));
    expect(mocks.api.prepareSegmentationHandoff).toHaveBeenCalledExactlyOnceWith(
      "demo", "img-a", index, index === 3 ? savedRevision : initialRevision);
    if (index === 3) {
      const [a, region, c, d] = mixedShapes;
      expect(mocks.api.saveAnnotation).toHaveBeenCalledExactlyOnceWith(
        "demo", "img-a", { ...annotation, shapes: [a, d, c, region] }, initialRevision);
      expect(mocks.api.saveAnnotation.mock.invocationCallOrder[0]).toBeLessThan(mocks.api.prepareSegmentationHandoff.mock.invocationCallOrder[0]);
    } else expect(mocks.api.saveAnnotation).not.toHaveBeenCalled();
  });

  it("BAT-01A rechecks the full set after a pending save even if the primary ID stays the same", async () => {
    const spy = vi.spyOn(canvasModule, "AnnotationCanvas");
    onTestFinished(() => spy.mockRestore());
    const { canvas, b, menu } = await openMixedHandoff();
    let finish!: () => void;
    mocks.api.saveAnnotation.mockReturnValueOnce(new Promise((resolve) => {
      finish = () => resolve({ saved: true, shape_count: 4, revision: savedRevision });
    }));
    fireEvent.click(b);
    fireEvent.keyDown(canvas, { key: "]", ctrlKey: true });
    const rows = screen.getByLabelText("標注物件清單").children;
    const aId = rows[0].getAttribute("data-shape-id")!;
    const bId = rows[3].getAttribute("data-shape-id")!;
    fireEvent.click(await menu());
    await waitFor(() => expect(mocks.api.saveAnnotation).toHaveBeenCalledTimes(1));
    // A delayed selection report must not become a whole-image or primary-only request.
    act(() => spy.mock.lastCall![0].onSelectionChange?.({ id: bId, ids: new Set([aId, bId]), canHandoff: true }));
    await act(async () => finish());
    expect(mocks.api.prepareSegmentationHandoff).not.toHaveBeenCalled();
    expect(mocks.openSegmentation).not.toHaveBeenCalled();
    expect(screen.getByText(/選取.*已變更/)).toBeVisible();
  });

  it.each([1, 0, 3])("GEO-01A sends B at its saved index %i and keeps protected slots intact", async (index) => {
    const { canvas, b, menu, annotation } = await openMixedHandoff();
    fireEvent.click(b);
    if (index !== 1) fireEvent.keyDown(canvas, { key: index === 0 ? "[" : "]", ctrlKey: true });
    const [a, region, c, d] = mixedShapes;
    const shapes = index === 0 ? [region, a, c, d] : index === 3 ? [a, d, c, region] : mixedShapes;
    expect(b.closest(".box-row")).toBe(screen.getByLabelText("標注物件清單").children[index]);
    fireEvent.click(await menu());
    await waitFor(() => expect(mocks.openSegmentation).toHaveBeenCalledTimes(1));
    expect(mocks.api.prepareSegmentationHandoff).toHaveBeenCalledExactlyOnceWith(
      "demo", "img-a", index, index === 1 ? initialRevision : savedRevision);
    if (index === 1) expect(mocks.api.saveAnnotation).not.toHaveBeenCalled();
    else {
      expect(mocks.api.saveAnnotation).toHaveBeenCalledExactlyOnceWith("demo", "img-a", { ...annotation, shapes }, initialRevision);
      expect(mocks.api.saveAnnotation.mock.invocationCallOrder[0]).toBeLessThan(mocks.api.prepareSegmentationHandoff.mock.invocationCallOrder[0]);
    }
  });

  it.each(["hide", "switch"])("GEO-01A cancels a pending save-to-handoff when selection changes (%s)", async (action) => {
    const { canvas, b, menu } = await openMixedHandoff();
    let finish!: () => void;
    mocks.api.saveAnnotation.mockReturnValueOnce(new Promise((resolve) => {
      finish = () => resolve({ saved: true, shape_count: 4, revision: savedRevision });
    }));
    fireEvent.click(screen.getByRole("button", { name: "選取第 1 個框選" }));
    fireEvent.keyDown(canvas, { key: "ArrowRight" });
    fireEvent.click(b);
    fireEvent.click(await menu());
    await waitFor(() => expect(mocks.api.saveAnnotation).toHaveBeenCalledTimes(1));
    expect(mocks.api.prepareSegmentationHandoff).not.toHaveBeenCalled();
    if (action === "hide") fireEvent.click(screen.getByLabelText("顯示「region」"));
    else fireEvent.click(screen.getByRole("button", { name: "選取第 2 個框選" }));
    await act(async () => finish());
    expect(mocks.api.prepareSegmentationHandoff).not.toHaveBeenCalled();
    expect(mocks.openSegmentation).not.toHaveBeenCalled();
    expect(screen.getByText(/選取.*已變更/)).toBeVisible();
  });

  it("GEO-01B blocks a lost selection until an explicit deselect permits whole-image handoff", async () => {
    const { canvas, b, menu } = await openMixedHandoff();
    fireEvent.click(b);
    fireEvent.click(screen.getByLabelText("顯示「region」"));
    const blocked = await menu();
    expect(blocked).toBeDisabled();
    expect(blocked).toHaveAccessibleDescription(/選取.*失效/);
    fireEvent.keyDown(blocked, { key: "Escape" });
    fireEvent.keyDown(canvas, { key: "Escape" });
    fireEvent.click(await menu());
    await waitFor(() => expect(mocks.api.prepareSegmentationHandoff).toHaveBeenCalledExactlyOnceWith(
      "demo", "img-a", null, initialRevision));
  });

  it.each([false, true])("GEO-01B blocks original-only handoff even with selection = %s", async (select) => {
    const { b, menu } = await openMixedHandoff();
    if (select) fireEvent.click(b);
    fireEvent.click(screen.getByText("輔助"));
    fireEvent.click(screen.getByRole("button", { name: "原圖" }));
    const blocked = await menu();
    expect(blocked).toBeDisabled();
    expect(blocked).toHaveAccessibleDescription(/原圖/);
    expect(mocks.api.prepareSegmentationHandoff).not.toHaveBeenCalled();
  });

  it.each([
    [{ annotation_read_only_reason: "受保護的標注檔" }, /受保護的標注檔/],
    [{ revision: "" }, /版本/],
  ] as const)("GEO-01B disables handoff before any write for %o", async (overrides, message) => {
    const { b, menu } = await openMixedHandoff(overrides);
    fireEvent.click(b);
    const action = await menu();
    expect(action).toBeDisabled();
    expect(action).toHaveAccessibleDescription(message);
    expect(mocks.api.saveAnnotation).not.toHaveBeenCalled();
    expect(mocks.api.prepareSegmentationHandoff).not.toHaveBeenCalled();
  });

  it("GEO-01A retains the reordered selection and skips handoff after a failed save", async () => {
    const { b, canvas, menu } = await openMixedHandoff();
    mocks.api.saveAnnotation.mockRejectedValueOnce(new Error("無法寫入測試檔"));
    fireEvent.click(b);
    fireEvent.keyDown(canvas, { key: "[", ctrlKey: true });
    fireEvent.click(await menu());
    expect(await screen.findByText(/無法寫入測試檔/)).toBeVisible();
    expect(b).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "保存標注" })).toBeEnabled();
    expect(mocks.api.prepareSegmentationHandoff).not.toHaveBeenCalled();
    expect(mocks.openSegmentation).not.toHaveBeenCalled();
  });

  it.each(["missing", "unsupported", "ineligible", "empty", "mismatched"])("GEO-01B rejects %s selection with a reason and no fallback", async (mode) => {
    const spy = vi.spyOn(canvasModule, "AnnotationCanvas");
    onTestFinished(() => spy.mockRestore());
    const { b, menu } = await openMixedHandoff();
    fireEvent.click(b);
    const rows = screen.getByLabelText("標注物件清單").children;
    const id = mode === "missing" ? "removed-id" : rows[mode === "unsupported" ? 2 : 1].getAttribute("data-shape-id")!;
    const ids = new Set(mode === "empty" ? [] : [mode === "mismatched" ? rows[0].getAttribute("data-shape-id")! : id]);
    act(() => spy.mock.lastCall![0].onSelectionChange?.({ id, ids, canHandoff: mode !== "ineligible" }));
    const blocked = await menu();
    expect(blocked).toBeDisabled();
    expect(blocked).toHaveAccessibleDescription(/選取|物件/);
    expect(mocks.api.prepareSegmentationHandoff).not.toHaveBeenCalled();
    expect(mocks.api.saveAnnotation).not.toHaveBeenCalled();
  });

  it.each([false, true])("hands off the selected rectangle at its saved document index (move to back = %s)", async (reorder) => {
    const context = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    onTestFinished(() => context.mockRestore());
    const a = { label: "scratch", shape_type: "rectangle", points: [[1, 2], [6, 10]] };
    const b = { label: "region", shape_type: "polygon", points: [[1, 1], [6, 1], [6, 8]] };
    const c = { label: "scratch", shape_type: "rectangle", points: [[9, 3], [20, 12]], group_id: 8 };
    const annotation = { imagePath: "panel-a.png", imageWidth: 40, imageHeight: 30, shapes: [a, b, c] };
    mocks.api.detail.mockResolvedValue({ item: itemA, annotation, revision: initialRevision });
    mocks.api.saveAnnotation.mockResolvedValue({ saved: true, shape_count: 3, revision: savedRevision });
    const host = nativeParent();
    mocks.api.prepareSegmentationHandoff.mockResolvedValue({ task_id: "ticket-1", annotation });
    mocks.api.segmentationHandoffImage.mockResolvedValue(new Blob(["image"], { type: "image/png" }));
    mocks.openSegmentation.mockResolvedValue(undefined);
    render(<App />);
    const canvas = await screen.findByLabelText("圖片與標注框");
    host.send({ type: "NATIVEAPP_SEGMENTATION_CAPABILITIES", available: true });
    fireEvent.click(await screen.findByRole("button", { name: "選取第 2 個框選" }));
    fireEvent.keyDown(canvas, { key: "ArrowRight" });
    if (reorder) fireEvent.keyDown(canvas, { key: "[", ctrlKey: true });
    await userEvent.click(await screen.findByRole("button", { name: "工具" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "送到 Segmentation" }));
    await waitFor(() => expect(mocks.api.prepareSegmentationHandoff).toHaveBeenCalledWith("demo", "img-a", reorder ? 0 : 2, savedRevision));
    const moved = { ...c, points: [[10, 3], [21, 12]] };
    expect(mocks.api.saveAnnotation).toHaveBeenCalledWith("demo", "img-a", { ...annotation, shapes: reorder ? [moved, b, a] : [a, b, moved] }, initialRevision);
    expect(mocks.api.saveAnnotation.mock.invocationCallOrder[0]).toBeLessThan(mocks.api.prepareSegmentationHandoff.mock.invocationCallOrder[0]);
  });

  it("FND-04B warns before leaving during Segmentation transfer and editing, and releases after cancellation", async () => {
    const host = nativeParent();
    mocks.api.detail.mockResolvedValue(opened);
    mocks.openSegmentation.mockResolvedValue(undefined);
    let prepared!: () => void;
    mocks.api.prepareSegmentationHandoff.mockReturnValue(new Promise((resolve) => {
      prepared = () => resolve({ task_id: "ticket-1", annotation: { imagePath: "panel-a.png", shapes: [] } });
    }));
    mocks.api.segmentationHandoffImage.mockResolvedValue(new Blob(["image"], { type: "image/png" }));
    render(<App />);
    await screen.findByRole("button", { name: "下一張影像" });
    host.send({ type: "NATIVEAPP_SEGMENTATION_CAPABILITIES", available: true });
    fireEvent.click(await screen.findByRole("button", { name: "工具" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "送到 Segmentation" }));
    await waitFor(() => expect(mocks.api.prepareSegmentationHandoff).toHaveBeenCalled());
    host.request("transferring", false);
    expect(closeBlocked()).toBe(true);
    expect(screen.getByText(/正在與 Segmentation 交接/)).toBeVisible();
    await act(async () => prepared());
    fireEvent.click(await screen.findByRole("button", { name: "工具" }));
    expect(await screen.findByRole("menuitem", { name: "Segmentation 編修中" })).toBeDisabled();
    host.request("editing", false);
    expect(closeBlocked()).toBe(true);
    expect(screen.getByText(/請先在 Segmentation/)).toBeVisible();
    host.send({ type: "NATIVEAPP_SEGMENTATION_CANCELLED", taskId: "ticket-1" });
    await screen.findByRole("menuitem", { name: "送到 Segmentation" });
    host.request("returned", true);
    expect(closeBlocked()).toBe(false);
  });

  it("uses native host pickers to fill local dataset, model, tool and export paths", async () => {
    mocks.desktopHost = true;
    mocks.pickDirectory
      .mockResolvedValueOnce("D:\\datasets\\inspection")
      .mockResolvedValueOnce("D:\\exports\\inspection");
    mocks.pickModelFile.mockResolvedValue("D:\\models\\yolo.pt");
    mocks.pickExecutable.mockResolvedValue("C:\\Tools\\labelme.exe");
    render(<App />);
    await screen.findByRole("heading", { name: "標注工作台" });
    await screen.findByLabelText("圖片與標注框");
    const stages = within(screen.getByRole("navigation", { name: "工作流程" }));

    fireEvent.click(stages.getByRole("button", { name: /資料集/ }));
    fireEvent.click(screen.getByRole("button", { name: "選擇影像資料夾…" }));
    await waitFor(() => expect(screen.getByRole("textbox", { name: "資料夾路徑" })).toHaveValue("D:\\datasets\\inspection"));

    fireEvent.click(stages.getByRole("button", { name: /標注工作台/ }));
    fireEvent.click(screen.getByRole("tab", { name: "AI 預標注" }));
    fireEvent.click(screen.getByRole("button", { name: "選擇模型檔案…" }));
    await waitFor(() => expect(screen.getByPlaceholderText("選擇或輸入本機 .pt 模型")).toHaveValue("D:\\models\\yolo.pt"));
    fireEvent.click(screen.getByRole("tab", { name: "設定" }));
    fireEvent.click(screen.getByRole("button", { name: "選擇工具執行檔…" }));
    await waitFor(() => expect(screen.getByPlaceholderText("工具未加入 PATH 時指定")).toHaveValue("C:\\Tools\\labelme.exe"));

    fireEvent.click(stages.getByRole("button", { name: /匯出/ }));
    fireEvent.click(screen.getByRole("button", { name: "選擇匯出資料夾…" }));
    await waitFor(() => expect(screen.getByRole("textbox", { name: "資料夾路徑" })).toHaveValue("D:\\exports\\inspection"));
  }, 15_000);

  it("uses the local service for browser folder selection and keeps the existing path on cancellation", async () => {
    mocks.api.directoryPickerAvailable.mockResolvedValue(true);
    mocks.api.pickLocalDirectory
      .mockResolvedValueOnce({ path: "/Users/local/影像 檢查" })
      .mockResolvedValueOnce({ path: null })
      .mockResolvedValueOnce({ path: "/Users/local/輸出" });
    render(<App />);
    const stages = within(await screen.findByRole("navigation", { name: "工作流程" }));
    fireEvent.click(stages.getByRole("button", { name: "資料集" }));

    const source = await screen.findByRole("button", { name: "選擇影像資料夾…" });
    fireEvent.click(source);
    await waitFor(() => expect(screen.getByLabelText("資料夾路徑")).toHaveValue("/Users/local/影像 檢查"));
    fireEvent.click(source);
    await waitFor(() => expect(source).toBeEnabled());
    expect(screen.getByLabelText("資料夾路徑")).toHaveValue("/Users/local/影像 檢查");
    expect(mocks.api.pickLocalDirectory.mock.calls).toEqual([["dataset", undefined], ["dataset", "/Users/local/影像 檢查"]]);
    expect(mocks.pickDirectory).not.toHaveBeenCalled();

    fireEvent.click(stages.getByRole("button", { name: "匯出" }));
    fireEvent.click(await screen.findByRole("button", { name: "選擇匯出資料夾…" }));
    await waitFor(() => expect(screen.getByLabelText("資料夾路徑")).toHaveValue("/Users/local/輸出"));
    expect(mocks.api.pickLocalDirectory).toHaveBeenLastCalledWith("export", undefined);
  });

  async function showSourceForm() {
    render(<App />);
    const workflow = within(await screen.findByRole("navigation", { name: "工作流程" }));
    await userEvent.click(workflow.getByRole("button", { name: "資料集" }));
    return screen.getByLabelText("資料夾路徑");
  }

  it("waits for folder access before enabling selection and honors an explicit unmanaged NativeApp session", async () => {
    mocks.nativeAppHost = true;
    let resolveAccess!: (required: boolean) => void;
    mocks.api.requiresFolderGrant.mockReturnValue(new Promise<boolean>((resolve) => { resolveAccess = resolve; }));
    const field = await showSourceForm();
    expect(field).toHaveAttribute("readonly");
    expect(field).toHaveAttribute("placeholder", "正在確認資料夾權限…");
    expect(screen.getByRole("button", { name: "選擇影像資料夾…" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "掃描預覽" })).toBeDisabled();
    expect(screen.getByRole("button", { name: /開啟資料夾並開始標注/ })).toBeDisabled();
    await act(async () => resolveAccess(false));
    expect(field).not.toHaveAttribute("readonly");
    expect(screen.getByRole("button", { name: "選擇影像資料夾…" })).toBeEnabled();
  });

  it("keeps folder access locked after a failed check and lets the user retry", async () => {
    mocks.api.requiresFolderGrant.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(false);
    const field = await showSourceForm();
    expect(field).toHaveAttribute("readonly");
    expect(field).toHaveAttribute("placeholder", "無法確認資料夾權限");
    await userEvent.click(screen.getByRole("button", { name: "重新確認資料夾權限" }));
    expect(field).not.toHaveAttribute("readonly");
    expect(mocks.api.requiresFolderGrant).toHaveBeenCalledTimes(2);
  });

  it("keeps the managed source read-only and preserves its grant when reselection is cancelled", async () => {
    mocks.nativeAppHost = true;
    mocks.api.requiresFolderGrant.mockResolvedValue(true);
    let cancel!: () => void;
    mocks.pickDirectory.mockResolvedValueOnce({ grantId: "grant_a", displayName: "檢查圖" })
      .mockReturnValueOnce(new Promise<null>((resolve) => { cancel = () => resolve(null); }));
    mocks.api.previewLocalSource.mockResolvedValue({ total: 2, unreadable: 0, formats: {}, samples: [] });
    const field = await showSourceForm();
    expect(field).toHaveAttribute("readonly");
    expect(field).toHaveValue("");
    expect(field).toHaveAttribute("placeholder", "尚未選擇影像資料夾");
    const preview = screen.getByRole("button", { name: "掃描預覽" });
    const open = screen.getByRole("button", { name: /開啟資料夾並開始標注/ });
    expect(preview).toBeDisabled();
    expect(open).toBeDisabled();
    const picker = screen.getByRole("button", { name: "選擇影像資料夾…" });
    fireEvent.click(picker);
    await waitFor(() => expect(field).toHaveValue("檢查圖"));
    fireEvent.click(picker);
    expect(picker).toBeDisabled();
    expect(preview).toBeDisabled();
    expect(open).toBeDisabled();
    await act(async () => cancel());
    expect(field).toHaveValue("檢查圖");
    expect(open).toBeEnabled();
    fireEvent.click(preview);
    await waitFor(() => expect(mocks.api.previewLocalSource).toHaveBeenCalledWith(expect.objectContaining({ folder_grant_id: "grant_a" })));
    expect(mocks.api.createDataset).not.toHaveBeenCalled();
  });

  it.each(["previewLocalSource", "createDataset"] as const)("recovers from a rejected grant during %s without losing scan settings", async (operation) => {
    mocks.nativeAppHost = true;
    mocks.api.requiresFolderGrant.mockResolvedValue(true);
    mocks.pickDirectory.mockResolvedValueOnce({ grantId: "expired", displayName: "檢查圖" })
      .mockResolvedValueOnce({ grantId: "renewed", displayName: "檢查圖" });
    mocks.api.previewLocalSource.mockResolvedValue({ total: 2, unreadable: 0, formats: { ".png": 2 }, samples: [] });
    mocks.api.createDataset.mockResolvedValue(manifest);
    mocks.api[operation].mockRejectedValueOnce(Object.assign(new Error("Forbidden"), { status: 403 }));
    const field = await showSourceForm();
    await userEvent.click(screen.getByRole("button", { name: "選擇影像資料夾…" }));
    await userEvent.click(screen.getByLabelText("包含子資料夾"));
    await userEvent.click(screen.getByText(/掃描格式/));
    await userEvent.click(screen.getByLabelText(".JPG"));
    const preview = screen.getByRole("button", { name: "掃描預覽" });
    const open = screen.getByRole("button", { name: /開啟資料夾並開始標注/ });
    await userEvent.click(preview);
    if (operation === "createDataset") await userEvent.click(open);
    expect(await screen.findByRole("alert")).toHaveTextContent(/授權.*重新選擇/);
    expect(screen.queryByLabelText("資料來源掃描結果")).not.toBeInTheDocument();
    expect(preview).toBeDisabled();
    expect(open).toBeDisabled();
    fireEvent.submit(field.closest("form")!);
    expect(mocks.api.createDataset).toHaveBeenCalledTimes(operation === "createDataset" ? 1 : 0);
    await userEvent.click(screen.getByRole("button", { name: "重新選擇影像資料夾…" }));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    const source = { folder_grant_id: "renewed", recursive: false, extensions: [".jpeg", ".png", ".bmp", ".webp", ".tif", ".tiff"] };
    await userEvent.click(preview);
    expect(mocks.api.previewLocalSource).toHaveBeenLastCalledWith(source);
    expect(screen.getByLabelText("資料來源掃描結果")).toHaveTextContent("2 張符合條件");
    await userEvent.click(open);
    expect(mocks.api.createDataset).toHaveBeenLastCalledWith({ ...source, mode: "local", manifest_name: "" });
    expect(await screen.findByRole("heading", { name: "標注工作台" })).toBeVisible();
  });

  it("uses the selected LV handoff ID for both requests even when two batches share a folder", async () => {
    mocks.nativeAppHost = true;
    mocks.api.requiresFolderGrant.mockResolvedValue(true);
    mocks.api.pendingLvHandoffs.mockResolvedValue({ handoffs: [
      { id: "lv1", folder_path: "/same/images", name: "A" },
      { id: "lv2", folder_path: "/same/images", name: "B" },
    ] });
    mocks.api.previewLocalSource.mockResolvedValue({ total: 2, unreadable: 0, formats: {}, samples: [] });
    mocks.api.createDataset.mockResolvedValue(manifest);
    const field = await showSourceForm();
    await userEvent.selectOptions(await screen.findByLabelText("VisualLatent 待處理交辦"), "lv2");
    expect(field).toHaveValue("B");
    await userEvent.click(screen.getByRole("button", { name: "掃描預覽" }));
    await userEvent.click(screen.getByRole("button", { name: /開啟資料夾並開始標注/ }));
    const source = { lv_handoff_id: "lv2", recursive: false, extensions: expect.any(Array) };
    expect(mocks.api.previewLocalSource).toHaveBeenCalledWith(source);
    expect(mocks.api.createDataset).toHaveBeenCalledWith({ ...source, mode: "local", manifest_name: "B" });
    expect(mocks.pickDirectory).not.toHaveBeenCalled();
  });

  it.each(["/path-only", { grantId: "bad/id", displayName: "invalid" }])("refuses an invalid selection on legacy NativeApp sessions without restricting export paths (%j)", async (selection) => {
    mocks.nativeAppHost = true;
    mocks.pickDirectory.mockResolvedValueOnce(selection);
    const field = await showSourceForm();
    expect(field).toHaveAttribute("readonly");
    fireEvent.click(screen.getByRole("button", { name: "選擇影像資料夾…" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("未取得資料夾授權");
    expect(field).toHaveValue("");
    expect(screen.getByRole("button", { name: "掃描預覽" })).toBeDisabled();
    expect(screen.getByRole("button", { name: /開啟資料夾並開始標注/ })).toBeDisabled();
    fireEvent.submit(field.closest("form")!);
    expect(mocks.api.createDataset).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "匯出" }));
    expect(screen.getByLabelText("資料夾路徑")).not.toHaveAttribute("readonly");
  });

  it.each([false, undefined])("allows manual source entry on standalone Web (requires grant = %s)", async (required) => {
    mocks.api.requiresFolderGrant.mockResolvedValue(required);
    const field = await showSourceForm();
    expect(field).not.toHaveAttribute("readonly");
    fireEvent.change(field, { target: { value: "/images" } });
    expect(field).toHaveValue("/images");
    expect(screen.getByRole("button", { name: /開啟資料夾並開始標注/ })).toBeEnabled();
    mocks.api.previewLocalSource.mockResolvedValue({ total: 2, unreadable: 0, formats: {}, samples: [] });
    mocks.api.createDataset.mockResolvedValue(manifest);
    await userEvent.click(screen.getByRole("button", { name: "掃描預覽" }));
    await userEvent.click(screen.getByRole("button", { name: /開啟資料夾並開始標注/ }));
    const source = { folder_path: "/images", recursive: true, extensions: expect.any(Array) };
    expect(mocks.api.previewLocalSource).toHaveBeenCalledWith(source);
    expect(mocks.api.createDataset).toHaveBeenCalledWith({ ...source, mode: "local", manifest_name: "" });
  });

  it("does not offer manual source entry or a path-only picker when the service requires a grant", async () => {
    mocks.api.manifests.mockResolvedValue({ manifests: [] });
    mocks.api.directoryPickerAvailable.mockResolvedValue(true);
    mocks.api.requiresFolderGrant.mockResolvedValue(true);
    const field = await showSourceForm();
    expect(field).toHaveAttribute("readonly");
    expect(screen.queryByRole("button", { name: "選擇影像資料夾…" })).not.toBeInTheDocument();
    expect(screen.getByText(/請在 NativeApp 中選擇影像資料夾/)).toBeVisible();
    expect(screen.queryByText(/輸入本機資料夾路徑/)).not.toBeInTheDocument();
  });

  it("uses the NativeApp bridge for folders and imports a local model through the same-origin API", async () => {
    mocks.nativeAppHost = true;
    mocks.pickDirectory
      .mockResolvedValueOnce({ grantId: "hostgrant_source", displayName: "Inspection source" })
      .mockResolvedValueOnce({ grantId: "hostgrant_export", displayName: "Inspection output" });
    mocks.api.previewLocalSource.mockResolvedValue({ total: 1, unreadable: 0, formats: {}, samples: [] });
    render(<App />);
    await screen.findByRole("heading", { name: "標注工作台" });
    const stages = within(screen.getByRole("navigation", { name: "工作流程" }));

    const datasetTab = stages.getByRole("button", { name: /資料集/ });
    await waitFor(() => expect(datasetTab).toBeEnabled());
    fireEvent.click(datasetTab);
    fireEvent.click(screen.getByRole("button", { name: "選擇影像資料夾…" }));
    await waitFor(() => expect(screen.getByRole("textbox", { name: "資料夾路徑" })).toHaveValue("Inspection source"));
    fireEvent.click(screen.getByRole("button", { name: "掃描預覽" }));
    await waitFor(() => expect(mocks.api.previewLocalSource).toHaveBeenCalledWith(expect.objectContaining({ folder_grant_id: "hostgrant_source" })));
    expect(mocks.api.previewLocalSource.mock.calls[0][0]).not.toHaveProperty("folder_path");

    fireEvent.click(stages.getByRole("button", { name: /匯出/ }));
    fireEvent.click(screen.getByRole("button", { name: "選擇匯出資料夾…" }));
    await waitFor(() => expect(screen.getByRole("textbox", { name: "資料夾路徑" })).toHaveValue("Inspection output"));

    fireEvent.click(stages.getByRole("button", { name: /標注工作台/ }));
    fireEvent.click(screen.getByRole("tab", { name: "AI 預標注" }));
    fireEvent.change(screen.getByLabelText("匯入本機 YOLO 模型"), {
      target: { files: [new File(["model"], "yolo-local.pt", { type: "application/octet-stream" })] },
    });
    await waitFor(() => expect(screen.getByRole("textbox", { name: "模型檔案路徑" })).toHaveValue("yolo-local.pt"));
    fireEvent.click(screen.getByRole("button", { name: "試跑並預覽此圖" }));
    await waitFor(() => expect(mocks.api.previewModel).toHaveBeenCalled());
    expect(mocks.api.uploadLocalModel).toHaveBeenCalledWith(expect.objectContaining({ name: "yolo-local.pt" }));
    expect(mocks.api.previewModel.mock.calls[0][1]).toMatchObject({ provider: "yolo", model_path: `local-model:${"a".repeat(64)}.pt`, model_name: "yolo-local.pt" });
    expect(screen.queryByRole("button", { name: "選擇模型檔案…" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("tab", { name: "設定" }));
    expect(screen.getByRole("button", { name: "選擇工具執行檔…" })).toBeInTheDocument();
  }, 15_000);

  it("previews only the selected batch from the filtered scope", async () => {
    const items = [
      itemA,
      ...Array.from({ length: 101 }, (_, index) => ({
        ...itemB,
        item_id: `img-${index}`,
        name: `panel-${index}.png`,
      })),
    ];
    mocks.api.workspace.mockResolvedValue({ ...workspace, total: items.length, items });
    render(<App />);
    await screen.findByRole("heading", { name: "標注工作台" });
    fireEvent.click(await screen.findByRole("tab", { name: "AI 預標注" }));
    fireEvent.change(screen.getByPlaceholderText("選擇或輸入本機 .pt 模型"), {
      target: { value: "D:\\models\\yolo.pt" },
    });

    fireEvent.change(screen.getByLabelText("影像篩選"), { target: { value: "pending" } });
    fireEvent.change(screen.getByLabelText("推論範圍"), { target: { value: "filtered" } });
    fireEvent.change(screen.getByLabelText("選擇批次"), { target: { value: "1" } });
    fireEvent.click(screen.getByRole("button", { name: "預覽這批 1 張" }));

    await waitFor(() => expect(mocks.api.previewModel).toHaveBeenCalledWith("demo", expect.objectContaining({ item_ids: ["img-100"], existing: "skip" })));
    expect(await screen.findByRole("heading", { name: "推論預覽" })).toBeInTheDocument();
    expect(mocks.api.applyModel).not.toHaveBeenCalled();
  });

  it("previews the exact displayed filtered page, including when model setup precedes the preview", async () => {
    const items = Array.from({ length: 33 }, (_, index) => ({
      ...itemB,
      item_id: `img-${index}`,
      name: `panel-${index}.png`,
      has_annotation: index % 4 === 0,
    }));
    const pending = items.filter((item) => !item.has_annotation);
    mocks.api.workspace.mockResolvedValue({ ...workspace, total: items.length, items });
    mocks.api.detail.mockImplementation(async (_manifestId: string, itemId: string) => ({
      item: items.find((item) => item.item_id === itemId), annotation: { version: "2.4.0", shapes: [] },
    }));
    render(<App />);

    const queue = within(await screen.findByRole("complementary", { name: "影像佇列" }));
    const filter = queue.getByLabelText("影像篩選");
    fireEvent.change(filter, { target: { value: "pending" } });
    fireEvent.click(queue.getByRole("button", { name: "下一頁" }));
    const pageAction = queue.getByRole("button", { name: "本頁 AI 預標注" });
    expect(pageAction).toHaveTextContent("4 張");
    fireEvent.click(pageAction);
    expect(filter).toHaveValue("pending");
    expect(queue.getByText("2 / 2")).toBeInTheDocument();
    expect(mocks.api.previewModel).not.toHaveBeenCalled();

    const scope = screen.getByLabelText("推論範圍");
    expect(scope).toHaveValue("page");
    expect(within(scope).getByRole("option", { name: "目前影像" })).toBeInTheDocument();
    expect(within(scope).getByRole("option", { name: "篩選清單（24 張）" })).toBeInTheDocument();
    fireEvent.click(queue.getByRole("button", { name: "上一頁" }));
    fireEvent.change(screen.getByLabelText("模型檔案路徑"), { target: { value: "/models/local.pt" } });
    fireEvent.click(screen.getByRole("button", { name: "預覽所選頁面 4 張" }));
    await waitFor(() => expect(mocks.api.previewModel).toHaveBeenNthCalledWith(1, "demo", expect.objectContaining({
      item_ids: pending.slice(20).map((item) => item.item_id),
    })));
    await screen.findByRole("heading", { name: "推論預覽" });

    fireEvent.click(pageAction);
    await waitFor(() => expect(mocks.api.previewModel).toHaveBeenNthCalledWith(2, "demo", expect.objectContaining({
      item_ids: pending.slice(0, 20).map((item) => item.item_id),
    })));
    expect(filter).toHaveValue("pending");
    expect(queue.getByText("1 / 2")).toBeInTheDocument();
    expect(mocks.api.applyModel).not.toHaveBeenCalled();
  });

  it("confirms whole-dataset prediction once, applies bounded batches and reports an unmapped image", async () => {
    const items = Array.from({ length: 102 }, (_, index) => ({
      ...itemB, item_id: `img-${index}`, name: `panel-${index}.png`,
    }));
    mocks.api.workspace.mockResolvedValue({ ...workspace, total: items.length, items });
    const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true);
    const rectangle = { label: "scratch", shape_type: "rectangle", points: [[2, 2], [20, 20]] };
    const previewFor = (itemIds: string[]): ModelPreview => ({
      preview_id: `preview-${itemIds[0]}`, model_name: "local.pt", task: "detection", existing: "replace",
      labels: itemIds.includes("img-1") ? ["scratch", "unknown"] : ["scratch"],
      items: itemIds.map((item_id) => ({
        item_id, name: `${item_id}.png`, status: "ready",
        predictions: item_id === "img-1" ? [rectangle, { ...rectangle, label: "unknown" }] : [rectangle],
        overwrites_approved: item_id === "img-101",
      })),
    });
    let finishSecond!: (preview: ModelPreview) => void;
    const secondPreview = new Promise<ModelPreview>((resolve) => { finishSecond = resolve; });
    mocks.api.previewModel.mockImplementationOnce((_manifest: string, { item_ids }: { item_ids: string[] }) =>
      Promise.resolve(previewFor(item_ids))).mockReturnValueOnce(secondPreview);
    mocks.api.applyModel.mockImplementation(async (_manifest: string, { item_ids }: { item_ids: string[] }) => ({
      applied: item_ids.length, skipped: 0, errors: 0, detected: item_ids.length, items: [],
    }));
    render(<App />);
    fireEvent.click(await screen.findByRole("tab", { name: "AI 預標注" }));
    fireEvent.change(screen.getByLabelText("模型檔案路徑"), { target: { value: "/models/local.pt" } });
    fireEvent.change(screen.getByLabelText("搜尋影像名稱或資料夾"), { target: { value: "panel-0.png" } });
    fireEvent.click(screen.getByText("推論選項", { selector: "summary" }));
    fireEvent.change(screen.getByLabelText("處理既有物件標注"), { target: { value: "replace" } });
    fireEvent.click(screen.getByLabelText("也覆蓋已核准的影像"));
    const run = screen.getByRole("button", { name: "對整個資料集預標注（102 張）" });
    fireEvent.click(run);
    expect(mocks.api.previewModel).not.toHaveBeenCalled();
    fireEvent.click(run);
    expect(confirm).toHaveBeenNthCalledWith(2, expect.stringMatching(/102 張影像.*\n.*先備份.*\n.*已核准影像.*重新列為待審查/));
    await waitFor(() => expect(mocks.api.previewModel).toHaveBeenCalledTimes(2));
    expect(mocks.api.previewModel).toHaveBeenNthCalledWith(1, "demo", expect.objectContaining({
      item_ids: items.slice(0, 100).map((item) => item.item_id), existing: "replace", include_approved: true,
    }));
    expect(mocks.api.previewModel).toHaveBeenNthCalledWith(2, "demo", expect.objectContaining({ item_ids: ["img-100", "img-101"] }));
    expect(mocks.api.applyModel).toHaveBeenCalledExactlyOnceWith("demo", {
      preview_id: "preview-img-0", item_ids: items.slice(0, 100).filter((item) => item.item_id !== "img-1").map((item) => item.item_id),
      confirm_replacement: true, label_map: { scratch: "scratch" },
    });
    expect(screen.getByRole("progressbar", { name: "整個資料集預標注進度" })).toHaveAttribute("value", "100");
    expect(screen.getByText("img-1.png · 未對應 unknown")).toBeInTheDocument();

    await act(async () => { finishSecond(previewFor(["img-100", "img-101"])); });
    expect(mocks.api.applyModel).toHaveBeenNthCalledWith(2, "demo", {
      preview_id: "preview-img-100", item_ids: ["img-100", "img-101"],
      confirm_replacement: true, confirm_approved_replacement: true, label_map: { scratch: "scratch" },
    });
    expect(await screen.findByText(/已處理全資料集.*102 \/ 102.*已套用 101 張.*未對應 1 張/)).toBeInTheDocument();
    expect(screen.getByLabelText("搜尋影像名稱或資料夾")).toHaveValue("panel-0.png");
    expect(confirm).toHaveBeenCalledTimes(2);
    confirm.mockRestore();
  });

  it.each(["button", "pagehide"])("stops dataset prediction on %s without applying the already requested next preview", async (stop) => {
    const items = Array.from({ length: 101 }, (_, index) => ({
      ...itemB, item_id: `img-${index}`, name: `panel-${index}.png`,
    }));
    mocks.api.workspace.mockResolvedValue({ ...workspace, total: items.length, items });
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    const previewFor = (itemIds: string[]): ModelPreview => ({
      preview_id: `preview-${itemIds[0]}`, model_name: "local.pt", task: "detection", existing: "skip", labels: ["scratch"],
      items: itemIds.map((item_id) => ({ item_id, name: item_id, status: "ready",
        predictions: [{ label: "scratch", shape_type: "rectangle", points: [[2, 2], [20, 20]] }],
      })),
    });
    let finishSecond!: (preview: ModelPreview) => void;
    const secondPreview = new Promise<ModelPreview>((resolve) => { finishSecond = resolve; });
    mocks.api.previewModel.mockImplementationOnce((_manifest: string, { item_ids }: { item_ids: string[] }) =>
      Promise.resolve(previewFor(item_ids))).mockReturnValueOnce(secondPreview);
    mocks.api.applyModel.mockResolvedValue({ applied: 100, skipped: 0, errors: 0, detected: 100, items: [] });
    render(<App />);
    fireEvent.click(await screen.findByRole("tab", { name: "AI 預標注" }));
    fireEvent.change(screen.getByLabelText("模型檔案路徑"), { target: { value: "/models/local.pt" } });
    fireEvent.click(screen.getByRole("button", { name: "對整個資料集預標注（101 張）" }));
    await waitFor(() => expect(mocks.api.previewModel).toHaveBeenCalledTimes(2));

    if (stop === "button") fireEvent.click(screen.getByRole("button", { name: "停止處理" }));
    else fireEvent(window, new Event("pagehide"));
    await act(async () => { finishSecond(previewFor(["img-100"])); });
    expect(await screen.findByText(/已停止.*100 \/ 101.*已套用 100 張/)).toBeInTheDocument();
    expect(mocks.api.applyModel).toHaveBeenCalledTimes(1);
    expect(mocks.api.previewModel).toHaveBeenCalledTimes(2);
    confirm.mockRestore();
  });

  it("requires trust for a custom script and a label mapping before applying its preview", async () => {
    mocks.api.previewModel.mockResolvedValue({ preview_id: "python-preview", model_name: "predict.py", labels: ["model-scratch"], items: [
      { item_id: "img-a", name: "panel-a.png", status: "ready", predictions: [{ label: "model-scratch", score: .9, shape_type: "rectangle", points: [[2, 3], [12, 15]] }] },
    ] });
    render(<App />);
    fireEvent.click(await screen.findByRole("tab", { name: "AI 預標注" }));
    fireEvent.change(await screen.findByLabelText("模型來源"), { target: { value: "python" } });
    fireEvent.change(screen.getByLabelText("Python 腳本路徑"), { target: { value: "/model/predict.py" } });
    const preview = screen.getByRole("button", { name: "試跑並預覽此圖" });
    expect(preview).toBeDisabled();
    fireEvent.click(screen.getByLabelText("我信任這個本機腳本並允許執行"));
    await waitFor(() => expect(preview).toBeEnabled());
    fireEvent.click(preview);
    const mapping = await screen.findByLabelText(/model-scratch → 專案標籤/);
    expect(screen.getByRole("button", { name: "套用到 0 張影像" })).toBeDisabled();
    fireEvent.change(mapping, { target: { value: "label:scratch" } });
    expect(mocks.api.applyModel).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "套用到 1 張影像" }));
    await waitFor(() => expect(mocks.api.applyModel).toHaveBeenCalledWith("demo", {
      preview_id: "python-preview", label_map: { "model-scratch": "scratch" }, item_ids: ["img-a"],
    }));
    expect(await screen.findByText(/已套用 1 張/)).toBeInTheDocument();
  });

  it("maps whole-image model results to classification labels and makes replacement opt-in", async () => {
    mocks.api.previewModel.mockResolvedValue({
      preview_id: "classify-preview", model_name: "surface.pth", task: "classification", labels: ["defective"],
      items: [{ item_id: "img-a", name: "panel-a.png", status: "ready", predictions: [],
        classification: { label: "defective", score: .93 }, previous_classification: "OK" }],
    });
    render(<App />);
    fireEvent.click(await screen.findByRole("tab", { name: "AI 預標注" }));
    fireEvent.change(await screen.findByLabelText("模型來源"), { target: { value: "classifier" } });
    fireEvent.change(screen.getByLabelText("模型檔案路徑"), { target: { value: "/models/surface.pth" } });
    fireEvent.click(screen.getByText("推論選項", { selector: "summary" }));
    const overwrite = screen.getByRole("checkbox", { name: "允許更換已有的影像分類" });
    expect(overwrite).not.toBeChecked();
    fireEvent.click(overwrite);
    const previewButton = screen.getByRole("button", { name: "試跑並預覽此圖" });
    await waitFor(() => expect(previewButton).toBeEnabled());
    fireEvent.click(previewButton);
    await waitFor(() => expect(mocks.api.previewModel).toHaveBeenCalledWith("demo", expect.objectContaining({
      provider: "classifier", task: "classification", existing: "replace",
    })));
    const mapping = await screen.findByLabelText(/defective → 整張影像分類/);
    expect(within(mapping).queryByRole("option", { name: "scratch" })).not.toBeInTheDocument();
    expect(await screen.findByText("defective · 93%")).toBeInTheDocument();
    expect(screen.getByText("原有分類：OK")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "套用到 0 張影像" })).toBeDisabled();
    fireEvent.change(mapping, { target: { value: "label:NG" } });
    expect(mocks.api.applyModel).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "套用到 1 張影像" }));
    await waitFor(() => expect(mocks.api.applyModel).toHaveBeenCalledWith("demo", {
      preview_id: "classify-preview", label_map: { defective: "NG" }, item_ids: ["img-a"],
    }));
    expect(await screen.findByText(/已套用 1 張（1 個分類）/)).toBeInTheDocument();
  });

  it("UI-01B launches the selected external annotation tool for the current image", async () => {
    render(<App />);
    await screen.findByRole("heading", { name: "標注工作台" });
    await screen.findByRole("button", { name: /panel-a\.png/ });
    fireEvent.click(screen.getByRole("tab", { name: "設定" }));
    fireEvent.change(screen.getByLabelText("外部標注工具"), { target: { value: "labelme" } });
    fireEvent.change(screen.getByLabelText("工具執行檔（選填）"), {
      target: { value: "D:\\Tools\\labelme.exe" },
    });

    fireEvent.click(await screen.findByRole("button", { name: "工具" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /外部工具.*LabelMe/ }));

    await waitFor(() => expect(mocks.api.launchTool).toHaveBeenCalledWith(
      "demo", "img-a", "labelme", "D:\\Tools\\labelme.exe",
    ));
    expect(await screen.findByText("已要求本機標注工具開啟目前圖片")).toBeInTheDocument();
  });

  it("saves the current image before opening a different queue image in X-AnyLabeling", async () => {
    const rectangle = { label: "scratch", shape_type: "rectangle", points: [[2, 2], [20, 20]] };
    mocks.api.workspace.mockResolvedValue({ ...workspace, labels: ["scratch", "dent"] });
    mocks.api.detail.mockImplementation(async (_manifestId: string, itemId: string) => itemId === "img-b"
      ? { item: itemB, annotation: { version: "2.4.0", shapes: [] } }
      : { item: itemA, revision: initialRevision, annotation: { version: "2.4.0", shapes: [rectangle] } });
    mocks.api.saveAnnotation.mockRejectedValueOnce(new Error("保存失敗")).mockResolvedValue({ saved: true, shape_count: 1, revision: savedRevision });
    mocks.api.launchTool.mockResolvedValue({ launched: true, managed_folder: true });
    render(<App />);

    fireEvent.change(await screen.findByLabelText("第 1 個框選類別"), { target: { value: "dent" } });
    const open = screen.getByRole("button", { name: "在 X-AnyLabeling 開啟", description: "panel-b.png" });
    fireEvent.click(open);
    expect(await screen.findByText("保存失敗")).toBeInTheDocument();
    expect(mocks.api.launchTool).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: /panel-a\.png/ })).toHaveAttribute("aria-current", "true");
    expect(screen.getByLabelText("第 1 個框選類別")).toHaveValue("dent");

    fireEvent.click(open);
    await waitFor(() => expect(mocks.api.launchTool).toHaveBeenCalledWith("demo", "img-b", "x-anylabeling", ""));
    expect(mocks.api.saveAnnotation).toHaveBeenLastCalledWith("demo", "img-a", expect.objectContaining({
      shapes: [expect.objectContaining({ label: "dent" })],
    }), initialRevision);
    expect(mocks.api.saveAnnotation.mock.invocationCallOrder.at(-1)!).toBeLessThan(mocks.api.launchTool.mock.invocationCallOrder[0]);
    expect(screen.getByRole("button", { name: /panel-b\.png/ })).toHaveAttribute("aria-current", "true");
    expect(await screen.findByText("已要求 X-AnyLabeling 開啟批次工作副本中的目前圖片")).toBeInTheDocument();
  });

  it("opens model setup on a queue image without running an unconfigured or untrusted model", async () => {
    mocks.api.detail.mockImplementation(async (_manifestId: string, itemId: string) => ({
      item: itemId === "img-b" ? itemB : itemA, annotation: { version: "2.4.0", shapes: [] },
    }));
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "AI 預標注", description: "panel-b.png" }));
    expect(screen.getByRole("tab", { name: "AI 預標注", selected: true })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /panel-b\.png/ })).toHaveAttribute("aria-current", "true");
    expect(screen.getByRole("combobox", { name: "推論範圍" })).toHaveValue("single");
    expect(screen.getByRole("button", { name: "試跑並預覽此圖" })).toBeDisabled();
    expect(mocks.api.previewModel).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText("模型來源"), { target: { value: "python" } });
    fireEvent.change(screen.getByLabelText("Python 腳本路徑"), { target: { value: "/model/predict.py" } });
    fireEvent.click(screen.getByRole("button", { name: "AI 預標注", description: "panel-a.png" }));
    expect(await screen.findByText("確認信任腳本後即可試跑。")).toBeInTheDocument();
    expect(mocks.api.previewModel).not.toHaveBeenCalled();
  });

  it("preserves the editor draft before previewing only the clicked queue image and requires a separate apply", async () => {
    const rectangle = { label: "scratch", shape_type: "rectangle", points: [[2, 2], [20, 20]] };
    mocks.api.workspace.mockResolvedValue({ ...workspace, labels: ["scratch", "dent"] });
    mocks.api.detail.mockImplementation(async (_manifestId: string, itemId: string) => itemId === "img-b"
      ? { item: itemB, annotation: { version: "2.4.0", shapes: [] } }
      : { item: itemA, revision: initialRevision, annotation: { version: "2.4.0", shapes: [rectangle] } });
    mocks.api.saveAnnotation.mockRejectedValueOnce(new Error("保存失敗")).mockResolvedValue({ saved: true, shape_count: 1, revision: savedRevision });
    mocks.api.previewModel.mockResolvedValue({ preview_id: "row-preview", model_name: "local.pt", labels: ["scratch"], items: [
      { item_id: "img-b", name: "panel-b.png", status: "ready", predictions: [rectangle] },
    ] });
    render(<App />);

    fireEvent.click(await screen.findByRole("tab", { name: "AI 預標注" }));
    fireEvent.change(screen.getByLabelText("模型檔案路徑"), { target: { value: "/models/local.pt" } });
    fireEvent.change(screen.getByLabelText("推論範圍"), { target: { value: "filtered" } });
    fireEvent.click(screen.getByRole("tab", { name: "物件" }));
    fireEvent.change(await screen.findByLabelText("第 1 個框選類別"), { target: { value: "dent" } });
    const open = screen.getByRole("button", { name: "AI 預標注", description: "panel-b.png" });
    fireEvent.click(open);
    expect(await screen.findByText(/無法保存目前標注.*保存失敗/)).toBeInTheDocument();
    expect(mocks.api.previewModel).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: /panel-a\.png/ })).toHaveAttribute("aria-current", "true");
    expect(screen.getByLabelText("第 1 個框選類別")).toHaveValue("dent");

    fireEvent.click(open);
    expect(await screen.findByRole("heading", { name: "推論預覽" })).toBeInTheDocument();
    expect(mocks.api.previewModel).toHaveBeenCalledExactlyOnceWith("demo", expect.objectContaining({
      model_path: "/models/local.pt", item_ids: ["img-b"], existing: "skip",
    }));
    expect(mocks.api.saveAnnotation).toHaveBeenLastCalledWith("demo", "img-a", expect.objectContaining({
      shapes: [expect.objectContaining({ label: "dent" })],
    }), initialRevision);
    expect(mocks.api.saveAnnotation.mock.invocationCallOrder.at(-1)!).toBeLessThan(mocks.api.previewModel.mock.invocationCallOrder[0]);
    expect(mocks.api.applyModel).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "套用到 1 張影像" }));
    await waitFor(() => expect(mocks.api.applyModel).toHaveBeenCalledWith("demo", {
      preview_id: "row-preview", item_ids: ["img-b"], label_map: { scratch: "scratch" },
    }));
  });

  it("loads and creates a dataset from a remote Service", async () => {
    mocks.api.createDataset.mockResolvedValue({ manifest_id: "remote-manifest", name: "Remote inspection", item_count: 12 });
    render(<App />);
    await screen.findByRole("heading", { name: "標注工作台" });
    const stages = within(screen.getByRole("navigation", { name: "工作流程" }));
    const dataTab = stages.getByRole("button", { name: /資料集/ });
    await waitFor(() => expect(dataTab).toBeEnabled());
    fireEvent.click(dataTab);
    fireEvent.change(screen.getByLabelText("來源類型"), { target: { value: "remote" } });
    fireEvent.change(screen.getByLabelText("Service Base URL"), { target: { value: "http://internal.example:8080" } });
    fireEvent.click(screen.getByRole("button", { name: "載入資料集清單" }));
    await screen.findByRole("option", { name: "Remote inspection（12 張）" });
    fireEvent.click(screen.getByRole("button", { name: /下載資料集並開始標注/ }));
    await waitFor(() => expect(mocks.api.createDataset).toHaveBeenCalledWith({
      mode: "remote",
      service_url: "http://internal.example:8080",
      dataset_id: "remote-1",
      dataset_name: "Remote inspection",
      overwrite: false,
    }));
  });

  it("loads iWISC tasks and claims the selected task into a local dataset", async () => {
    mocks.api.createDataset.mockResolvedValue({ manifest_id: "iwisc-manifest", name: "iWISC-ant-01", item_count: 3, iwisc_ant_id: "ant-01" });
    render(<App />);
    await screen.findByRole("heading", { name: "標注工作台" });
    const dataTab = within(screen.getByRole("navigation", { name: "工作流程" })).getByRole("button", { name: /資料集/ });
    await waitFor(() => expect(dataTab).toBeEnabled());
    fireEvent.click(dataTab);
    fireEvent.change(screen.getByLabelText("來源類型"), { target: { value: "iwisc" } });
    await screen.findByRole("option", { name: /AOI Line 1/ });
    fireEvent.change(screen.getByLabelText("使用者 ID"), { target: { value: "worker-7" } });
    fireEvent.click(screen.getByRole("button", { name: "查看任務清單" }));
    expect(await screen.findByTestId("iwisc-task-ant-01")).toBeInTheDocument();
    expect(mocks.api.iwiscTasks).toHaveBeenCalledWith("tenant-1");
    fireEvent.click(screen.getByTestId("iwisc-task-ant-01"));
    fireEvent.click(screen.getByRole("button", { name: /認領任務並載入影像/ }));
    await waitFor(() => expect(mocks.api.createDataset).toHaveBeenCalledWith({
      mode: "iwisc",
      tenant_id: "tenant-1",
      ant_id: "ant-01",
      user_id: "worker-7",
    }));
    expect(await screen.findByText(/任務 ant-01 已載入/)).toBeInTheDocument();
  });

  it("completes a linked iWISC task and locks its editor when external delivery is unsupported", async () => {
    const openWorkspace = { ...workspace, iwisc_task: { task_id: "task-1", ant_id: "ant-01", ant_active: 1, annotated_by: "worker-7", delivery_status: "" } };
    const completedWorkspace = { ...openWorkspace, iwisc_task: { ...openWorkspace.iwisc_task, ant_active: 2, annotated_by: "worker-9", delivery_status: "unsupported", new_classification: "待確認" } };
    mocks.api.workspace.mockReset().mockResolvedValueOnce(openWorkspace).mockResolvedValue(completedWorkspace);
    render(<App />);
    const operator = await screen.findByLabelText("完成任務作業員工號");
    fireEvent.change(operator, { target: { value: "worker-9" } });
    fireEvent.change(screen.getByLabelText("任務最終分類結果（選填）"), { target: { value: "待確認" } });
    fireEvent.click(screen.getByRole("button", { name: /保存並完成任務/ }));

    await waitFor(() => expect(mocks.api.completeIwiscTask).toHaveBeenCalledWith("demo", "worker-9", "待確認"));
    expect(await screen.findByText("任務最終分類 待確認")).toBeInTheDocument();
    expect(within(screen.getByRole("region", { name: "iWISC 任務狀態" })).getByText(/外部結果回傳尚未支援/)).toBeInTheDocument();
    expect(screen.queryByLabelText("完成任務作業員工號")).not.toBeInTheDocument();
    expect(screen.getByText("此外部任務已完成，標注內容為唯讀。")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /保存標注/ })).toBeDisabled();
  });

  it("registers an iWISC connection without echoing the API key into the page", async () => {
    render(<App />);
    await screen.findByRole("button", { name: /panel-a\.png/ });
    fireEvent.click(within(screen.getByRole("navigation", { name: "工作流程" })).getByRole("button", { name: /資料集/ }));
    fireEvent.change(screen.getByLabelText("來源類型"), { target: { value: "iwisc" } });
    fireEvent.click(await screen.findByText("新增外部系統連線"));
    fireEvent.change(screen.getByLabelText("連線別名"), { target: { value: "AOI Line 2" } });
    fireEvent.change(screen.getByLabelText("iWISC Service 位址"), { target: { value: "https://aoi-2.internal" } });
    fireEvent.change(screen.getByLabelText("iWISC API 金鑰"), { target: { value: "secret-value" } });
    fireEvent.change(screen.getByLabelText("iWISC 結果回傳路徑"), { target: { value: "/tasks/{ant_id}/result" } });
    fireEvent.change(screen.getByLabelText("回傳任務 ID 欄位"), { target: { value: "platform_task_id" } });
    fireEvent.click(screen.getByRole("button", { name: "新增連線" }));
    await waitFor(() => expect(mocks.api.registerIwiscTenant).toHaveBeenCalledWith({
      system_name: "AOI Line 2",
      server_host_name: "https://aoi-2.internal",
      target_format: "coco",
      api_token: "secret-value",
      result_path: "/tasks/{ant_id}/result",
      result_method: "POST",
      result_task_id_field: "platform_task_id",
    }));
    expect(document.body.textContent).not.toContain("secret-value");
  });

  it("previews label-merge impact and requires confirmation before changing labels", async () => {
    const analysis = {
      manifest_id: "demo",
      label_map: { scratch: 2, dent: 1, stain: 1 },
      label_counts: { scratch: 3, dent: 2, stain: 1 },
      near_dupes: [],
      classification_counts: { scratch: 1, stain: 2 },
      total_items: 2,
      annotated_xany: 2,
      export_count: 0,
    };
    mocks.api.labels.mockResolvedValue(analysis);
    mocks.api.labelAction.mockResolvedValue({
      updated: 3,
      labels: {
        ...analysis,
        label_map: { stain: 3 },
        label_counts: { stain: 6 },
        classification_counts: { stain: 3 },
      },
    });
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    const user = userEvent.setup();

    render(<App />);
    const workflow = within(await screen.findByRole("navigation", { name: "工作流程" }));
    fireEvent.click(workflow.getByRole("button", { name: /資料集/ }));
    fireEvent.click(screen.getByRole("button", { name: "標籤管理" }));
    await screen.findByText("標籤使用狀況");
    await user.selectOptions(screen.getByLabelText("選擇要合併的標籤"), ["scratch", "dent"]);
    await user.selectOptions(screen.getByLabelText("合併後保留的標籤"), "stain");

    const preview = screen.getByTestId("merge-impact-preview");
    expect(preview).toHaveTextContent("修改 3 次標注檔案");
    expect(preview).toHaveTextContent("5 個框與 1 個圖片分類值");
    expect(preview).toHaveTextContent("目標「stain」目前有 1 張圖片、1 個框與 2 個圖片分類值");

    const mergeButton = screen.getByRole("button", { name: "合併選取標籤" });
    fireEvent.click(mergeButton);
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining("3 次標注檔案"));
    expect(mocks.api.labelAction).not.toHaveBeenCalled();

    confirm.mockReturnValue(true);
    fireEvent.click(mergeButton);
    await waitFor(() => expect(mocks.api.labelAction).toHaveBeenCalledWith("demo", "merge", {
      sources: ["scratch", "dent"],
      target: "stain",
    }));
    await waitFor(() => expect(screen.queryByTestId("merge-impact-preview")).not.toBeInTheDocument());
    confirm.mockRestore();
  });

  it("reloads selected annotations when a label mutation fails after editing a sidecar", async () => {
    let firstFileChanged = false;
    mocks.api.detail.mockImplementation(async () => ({ item: itemA, annotation: { shapes: [{
      shape_type: "rectangle", label: firstFileChanged ? "stain" : "scratch", points: [[2, 2], [12, 12]],
    }] } }));
    mocks.api.labels.mockResolvedValue({ total_items: 2, label_map: { scratch: 1 }, label_counts: { scratch: 1 } });
    mocks.api.labelAction.mockImplementation(async () => {
      firstFileChanged = true;
      throw new Error("後續檔案寫入失敗");
    });
    render(<App />);
    expect(await screen.findByLabelText("第 1 個框選類別")).toHaveValue("scratch");
    const workflow = within(screen.getByRole("navigation", { name: "工作流程" }));
    fireEvent.click(workflow.getByRole("button", { name: "資料集" }));
    fireEvent.click(screen.getByRole("button", { name: "標籤管理" }));
    fireEvent.click(await screen.findByRole("button", { name: "改名" }));
    fireEvent.change(screen.getByLabelText("新標籤"), { target: { value: "stain" } });
    fireEvent.click(screen.getByRole("button", { name: "確認改名" }));
    expect(await screen.findByText("後續檔案寫入失敗")).toBeInTheDocument();
    fireEvent.click(workflow.getByRole("button", { name: "標注工作台" }));
    expect(await screen.findByLabelText("第 1 個框選類別")).toHaveValue("stain");
  });

  it("supports reversible pending-work filters", async () => {
    render(<App />);
    await screen.findByRole("button", { name: /panel-a\.png/ });
    fireEvent.click(await screen.findByRole("button", { name: "篩選與排序" }));
    fireEvent.change(screen.getByRole("combobox", { name: "影像篩選" }), { target: { value: "pending" } });
    expect(screen.queryByRole("button", { name: /panel-a\.png/ })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /panel-b\.png/ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "清除" }));
    expect(screen.getByRole("button", { name: /panel-a\.png/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /panel-b\.png/ })).toBeInTheDocument();
  });

  it("paginates at twenty items and combines filters after returning to the first page", async () => {
    const items = Array.from({ length: 21 }, (_, index) => {
      const even = index % 2 === 0;
      return {
        item_id: `page-${index}`,
        name: `panel-${String(index).padStart(2, "0")}.png`,
        image_url: "image",
        width: 40,
        height: 30,
        has_annotation: even,
        has_bbox: even,
        has_classification: even,
        classification: even ? "NG" : "OK",
        shape_count: even ? 1 : 0,
        labels: even ? ["scratch"] : [],
        max_conf: index === 20 ? 0.25 : 0.9,
        shapes: even ? [{ label: "scratch", shape_type: "rectangle", points: [[1, 1], [8, 8]], score: index === 20 ? 0.25 : 0.9 }] : [],
        review_status: "pending" as const,
      };
    });
    mocks.api.workspace.mockResolvedValue({ ...workspace, total: items.length, items });

    render(<App />);
    expect(await screen.findByRole("button", { name: /panel-00\.png/ })).toBeInTheDocument();
    expect(screen.getByText("21 張符合條件")).toBeInTheDocument();
    expect(screen.getByText("1 / 2")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /panel-19\.png/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /panel-20\.png/ })).not.toBeInTheDocument();

    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "下一頁" }));
    expect(screen.getByText("2 / 2")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /panel-20\.png/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "下一頁" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "上一頁" })).toBeEnabled();

    fireEvent.change(screen.getByPlaceholderText("搜尋檔名或資料夾…"), { target: { value: "panel-20" } });
    fireEvent.click(await screen.findByRole("button", { name: "篩選與排序" }));
    fireEvent.change(screen.getByRole("combobox", { name: "影像篩選" }), { target: { value: "annotated" } });
    fireEvent.change(screen.getByRole("combobox", { name: "分類篩選" }), { target: { value: "NG" } });
    await waitFor(() => expect(screen.getByRole("combobox", { name: "物件模型分數" })).toBeEnabled());
    fireEvent.change(screen.getByRole("combobox", { name: "物件模型分數" }), { target: { value: "threshold" } });
    expect(screen.getByText("1 張符合條件")).toBeInTheDocument();
    expect(screen.getByText("1 / 1")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /panel-20\.png/ })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "清除" }));
    expect(screen.getByText("21 張符合條件")).toBeInTheDocument();
    expect(screen.getByText("1 / 2")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /panel-00\.png/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /panel-20\.png/ })).not.toBeInTheDocument();
  }, 10_000);

  it("ranks the lowest fraction across the queue, includes ties and separates unscored images", async () => {
    const values = [0.9, 0.2, 0, null, 0.2];
    const items = values.map((score, index) => ({
      ...itemA, item_id: `rank-${index}`, name: `rank-${index}.png`,
      shapes: score === null ? [{ label: "scratch", shape_type: "polygon", points: [[0, 0], [5, 0], [0, 5]] }]
        : [{ label: "scratch", shape_type: "rectangle", points: [[1, 1], [8, 8]], score }],
    }));
    mocks.api.workspace.mockResolvedValue({ ...workspace, total: items.length, items });
    render(<App />);
    await screen.findByRole("button", { name: /rank-0\.png/ });
    fireEvent.click(await screen.findByRole("button", { name: "篩選與排序" }));
    const mode = screen.getByRole("combobox", { name: "物件模型分數" });
    await waitFor(() => expect(mode).toBeEnabled());
    fireEvent.change(mode, { target: { value: "percentile" } });
    expect(screen.getByRole("combobox", { name: "物件分數排序" })).toHaveValue("lowest");
    expect(screen.getByText("1 張符合條件")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /rank-2\.png/ })).toHaveTextContent("最低分 0%");
    fireEvent.change(screen.getByLabelText("最低影像比例"), { target: { value: "50" } });
    expect(screen.getByText("3 張符合條件")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /rank-1\.png/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /rank-4\.png/ })).toBeInTheDocument();
    fireEvent.change(mode, { target: { value: "threshold" } });
    fireEvent.change(screen.getByLabelText("分數門檻"), { target: { value: "30" } });
    expect(screen.getByText("3 張符合條件")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /rank-1\.png/ })).toHaveTextContent("1 個低分物件");
    fireEvent.change(mode, { target: { value: "unscored" } });
    expect(screen.getByText("1 張符合條件")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /rank-3\.png/ })).toHaveTextContent("無物件分數");
  });

  it("finds any object in an inclusive score range, including when another object scores lower", async () => {
    const itemWithScores = (name: string, scores: number[]) => ({
      ...itemA, item_id: name, name: `${name}.png`, shape_count: scores.length,
      shapes: scores.map((score) => ({ label: "defect", shape_type: "rectangle", points: [[1, 1], [8, 8]], score })),
    });
    const items = [itemWithScores("mixed", [0.2, 0.55]), itemWithScores("boundary-low", [0.4]),
      itemWithScores("boundary-high", [0.6]), itemWithScores("above", [0.61]), itemWithScores("below", [0.39])];
    mocks.api.workspace.mockResolvedValue({ ...workspace, total: items.length, items });
    render(<App />);
    await screen.findByRole("button", { name: /mixed\.png/ });
    fireEvent.click(await screen.findByRole("button", { name: "篩選與排序" }));
    const mode = screen.getByRole("combobox", { name: "物件模型分數" });
    await waitFor(() => expect(mode).toBeEnabled());
    fireEvent.change(mode, { target: { value: "range" } });
    expect(screen.getByText("3 張符合條件")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /mixed\.png/ })).toHaveTextContent("區間最低 55%");
    expect(screen.getByRole("button", { name: /boundary-low\.png/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /boundary-high\.png/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /above\.png/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /below\.png/ })).not.toBeInTheDocument();
    fireEvent.change(screen.getByRole("combobox", { name: "物件分數排序" }), { target: { value: "lowest" } });
    const rows = screen.getByLabelText("影像清單").querySelectorAll(".item-row");
    expect(rows[0]).toHaveTextContent("boundary-low.png");
    expect(rows[1]).toHaveTextContent("mixed.png");
    expect(rows[2]).toHaveTextContent("boundary-high.png");
  });

  it("BAT-02A keeps locks accessible on blank neighbours and clears them on a manifest switch", async () => {
    const other = { ...manifest, manifest_id: "other", name: "Other folder" };
    mocks.api.manifests.mockResolvedValue({ manifests: [manifest, other] });
    mocks.api.workspace.mockImplementation(async (id: string) => ({ ...workspace, manifest_id: id, manifest_name: id }));
    mocks.api.detail.mockImplementation(async (_id: string, image: string) =>
      image === itemB.item_id ? { item: itemB, annotation: { shapes: [] } } : opened);
    render(<App />);
    fireEvent.click(await screen.findByLabelText("鎖定「scratch」"));
    fireEvent.click(screen.getByRole("button", { name: "下一張影像" }));
    await waitFor(() => expect(screen.queryByLabelText("勾選第 1 個物件")).not.toBeInTheDocument());
    expect(await screen.findByLabelText("解鎖「scratch」")).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "上一張影像" }));
    expect(await screen.findByLabelText("勾選第 1 個物件")).toBeDisabled();
    expect(screen.getByLabelText("已選物件數量")).toHaveTextContent("已選 0 / 1");
    for (const id of ["other", "demo"]) {
      fireEvent.change(screen.getByRole("combobox", { name: "目前資料集" }), { target: { value: id } });
      await waitFor(() => expect(mocks.api.detail).toHaveBeenLastCalledWith(id, itemA.item_id, expect.any(AbortSignal)));
      expect(await screen.findByLabelText("鎖定「scratch」")).toBeEnabled();
      expect(screen.getByLabelText("勾選第 1 個物件")).toBeEnabled();
    }
    expect(mocks.api.saveAnnotation).not.toHaveBeenCalled();
  });

  it("restores confidence settings independently when switching workspaces", async () => {
    const other = { ...manifest, manifest_id: "other", name: "Other folder" };
    const defaults = { mode: "all", percentile: 20, threshold: 50, sortLowest: false };
    const saved: Record<string, typeof defaults | { mode: string; percentile: number; threshold: number; sortLowest: boolean }> = {};
    mocks.api.manifests.mockResolvedValue({ manifests: [manifest, other] });
    mocks.api.workspace.mockImplementation(async (id: string) => ({ ...workspace, manifest_id: id, manifest_name: id }));
    mocks.api.confidencePreferences.mockImplementation(async (id: string) => saved[id] ?? defaults);
    mocks.api.saveConfidencePreferences.mockImplementation(async (id: string, value: typeof defaults) => { saved[id] = value; return value; });
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "篩選與排序" }));
    const mode = await screen.findByRole("combobox", { name: "物件模型分數" });
    await waitFor(() => expect(mode).toBeEnabled());
    fireEvent.change(mode, { target: { value: "threshold" } });
    fireEvent.change(screen.getByLabelText("分數門檻"), { target: { value: "73" } });
    await waitFor(() => expect(saved.demo).toMatchObject({ mode: "threshold", threshold: 73 }));
    const workflow = within(screen.getByRole("navigation", { name: "工作流程" }));
    fireEvent.click(workflow.getByRole("button", { name: "資料集" }));
    await screen.findByRole("heading", { name: "資料集與標籤" });
    fireEvent.click(workflow.getByRole("button", { name: "標注工作台" }));
    await waitFor(() => expect(screen.getByRole("combobox", { name: "物件模型分數" })).toHaveValue("threshold"));
    expect(screen.getByLabelText("分數門檻")).toHaveValue(73);
    fireEvent.change(screen.getByRole("combobox", { name: "目前資料集" }), { target: { value: "other" } });
    await waitFor(() => expect(mocks.api.confidencePreferences).toHaveBeenCalledWith("other"));
    await waitFor(() => expect(screen.getByRole("combobox", { name: "物件模型分數" })).toHaveValue("all"));
    await waitFor(() => expect(screen.getByRole("combobox", { name: "物件模型分數" })).toBeEnabled());
    fireEvent.change(screen.getByRole("combobox", { name: "物件模型分數" }), { target: { value: "unscored" } });
    await waitFor(() => expect(saved.other).toMatchObject({ mode: "unscored" }));
    fireEvent.change(screen.getByRole("combobox", { name: "目前資料集" }), { target: { value: "demo" } });
    await waitFor(() => expect(screen.getByRole("combobox", { name: "物件模型分數" })).toHaveValue("threshold"));
    await waitFor(() => expect(screen.getByLabelText("分數門檻")).toHaveValue(73));
  });

  it("filters the review queue by review state and annotation label", async () => {
    vi.stubEnv("MODE", "full-workflow");
    const items = [
      { ...itemA, review_status: "approved" as const, labels: ["scratch"] },
      { ...itemB, review_status: "rejected" as const, labels: ["dent"] },
      { ...itemB, item_id: "img-c", name: "panel-c.png", review_status: "approved" as const, labels: ["dent"] },
    ];
    mocks.api.workspace.mockResolvedValue({ ...workspace, total: items.length, items, labels: ["scratch", "dent"] });

    render(<App />);
    await screen.findByRole("button", { name: /panel-a\.png/ });
    const workflow = within(screen.getByRole("navigation", { name: "工作流程" }));
    await userEvent.setup().click(workflow.getByRole("button", { name: /審核$/ }));
    expect(await screen.findByRole("heading", { name: "審核圖庫" })).toBeInTheDocument();

    const user = userEvent.setup();
    await user.selectOptions(screen.getByRole("combobox", { name: "影像篩選" }), "approved");
    const gallery = within(screen.getByRole("region", { name: "審核圖庫" }));
    expect(gallery.getByRole("button", { name: "詳細檢視 panel-a.png" })).toBeInTheDocument();
    expect(gallery.getByRole("button", { name: "詳細檢視 panel-c.png" })).toBeInTheDocument();
    expect(gallery.queryByRole("button", { name: "詳細檢視 panel-b.png" })).not.toBeInTheDocument();

    await user.selectOptions(screen.getByRole("combobox", { name: "標籤篩選" }), "dent");
    expect(screen.getByText("1 張符合條件")).toBeInTheDocument();
    expect(gallery.getByRole("button", { name: "詳細檢視 panel-c.png" })).toBeInTheDocument();
    expect(gallery.queryByRole("button", { name: "詳細檢視 panel-a.png" })).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "清除" }));
    expect(screen.getByText("3 張符合條件")).toBeInTheDocument();
    expect(gallery.getByRole("button", { name: "詳細檢視 panel-a.png" })).toBeInTheDocument();
    expect(gallery.getByRole("button", { name: "詳細檢視 panel-b.png" })).toBeInTheDocument();
    expect(gallery.getByRole("button", { name: "詳細檢視 panel-c.png" })).toBeInTheDocument();
  });

  it("filters by classification and saves image-level classification changes", async () => {
    render(<App />);
    await screen.findByRole("button", { name: /panel-a\.png/ });
    fireEvent.click(await screen.findByRole("button", { name: "篩選與排序" }));
    fireEvent.change(screen.getByRole("combobox", { name: "分類篩選" }), { target: { value: "OK" } });
    expect(screen.getByRole("button", { name: /panel-a\.png/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /panel-b\.png/ })).not.toBeInTheDocument();
    fireEvent.change(await screen.findByRole("combobox", { name: "分類結果" }), { target: { value: "NG" } });
    await waitFor(() => expect(mocks.api.saveClassification).toHaveBeenCalledWith("demo", "img-a", "NG"));
  });

  it("reviews in the default gallery, opens X-AnyLabeling explicitly, and returns to the same filter and image", async () => {
    vi.stubEnv("MODE", "full-workflow");
    mocks.api.workspace.mockResolvedValue({ ...workspace, annotation_tool: "labelme" });
    mocks.api.detail.mockResolvedValue({ item: itemA, annotation: {
      version: "2.4.0", shapes: [{ label: "scratch", shape_type: "rectangle", points: [[1, 1], [10, 10]] }],
    } });
    mocks.api.review.mockResolvedValueOnce({ status: "approved", comment: "已核對", reviewer: "operator" })
      .mockResolvedValueOnce({ status: "pending", comment: "" });
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("button", { name: /panel-a\.png/ });
    await user.click(within(screen.getByRole("navigation", { name: "工作流程" })).getByRole("button", { name: "審核" }));
    const labels = screen.getByRole("combobox", { name: "標籤篩選" });
    await user.selectOptions(labels, "scratch");
    const opener = screen.getByRole("button", { name: "詳細檢視 panel-a.png" });
    await user.click(opener);
    const dialogElement = await screen.findByRole("dialog", { name: "詳細檢視 · panel-a.png" });
    const dialog = within(dialogElement);
    expect(dialog.getByRole("button", { name: "關閉詳細檢視" })).toHaveFocus();
    expect(dialog.getByText("scratch")).toBeVisible();
    expect(dialog.getByText("OK")).toBeVisible();
    await user.click(dialog.getByRole("button", { name: "在 X-AnyLabeling 開啟" }));
    await waitFor(() => expect(mocks.api.launchTool).toHaveBeenCalledWith("demo", "img-a", "x-anylabeling", ""));
    const note = dialog.getByLabelText("審核備註");
    await user.type(note, "已核對");
    await user.click(dialog.getByRole("button", { name: "核准標注" }));
    await waitFor(() => expect(mocks.api.review).toHaveBeenCalledWith("demo", "img-a", "approved", "已核對"));
    expect(await dialog.findByText("operator")).toBeVisible();
    await user.click(dialog.getByRole("button", { name: "重設為待審" }));
    await user.click(dialog.getByRole("button", { name: "確認重設" }));
    await waitFor(() => expect(note).toHaveValue(""));
    fireEvent(dialogElement, new Event("cancel", { cancelable: true }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(opener).toHaveFocus();
    expect(opener).toHaveAttribute("aria-current", "true");
    expect(labels).toHaveValue("scratch");
    await user.click(opener);
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "開啟完整編輯器" }));
    expect(screen.getByRole("heading", { name: "審核決策" })).toBeInTheDocument();
    await waitFor(() => expect(Element.prototype.scrollIntoView).toHaveBeenCalledWith({ block: "start" }));
    expect(labels).toHaveValue("scratch");
  });

  it("waits for the selected image details before accepting a review note", async () => {
    vi.stubEnv("MODE", "full-workflow");
    let resolveItemBDetail!: (value: { item: typeof itemB; annotation: { version: string; shapes: never[] } }) => void;
    const itemBDetail = new Promise<{ item: typeof itemB; annotation: { version: string; shapes: never[] } }>((resolve) => {
      resolveItemBDetail = resolve;
    });
    mocks.api.detail.mockImplementation((_manifestId: string, itemId: string) => itemId === "img-b"
      ? itemBDetail
      : Promise.resolve({ item: itemA, annotation: { version: "2.4.0", shapes: [] } }));

    render(<App />);
    const user = userEvent.setup();
    await screen.findByRole("button", { name: /panel-a\.png/ });
    const workflow = within(screen.getByRole("navigation", { name: "工作流程" }));
    await user.click(workflow.getByRole("button", { name: /審核$/ }));
    await user.click(await screen.findByRole("button", { name: "詳細檢視 panel-b.png" }));
    await waitFor(() => expect(mocks.api.detail).toHaveBeenCalledWith("demo", "img-b", expect.any(AbortSignal)));

    const note = screen.getByLabelText("審核備註");
    expect(note).toBeDisabled();
    expect(screen.getByRole("button", { name: /退回修正/ })).toBeDisabled();
    await act(async () => {
      resolveItemBDetail({ item: itemB, annotation: { version: "2.4.0", shapes: [] } });
    });

    await waitFor(() => expect(note).toBeEnabled());
    await user.type(note, "需補標後重送");
    await user.click(screen.getByRole("button", { name: /退回修正/ }));
    await waitFor(() => expect(mocks.api.review).toHaveBeenCalledWith(
      "demo", "img-b", "rejected", "需補標後重送",
    ));
  });

  it("keeps the review gallery on the same 30-image page after closing a detail", async () => {
    vi.stubEnv("MODE", "full-workflow");
    const items = Array.from({ length: 31 }, (_, index) => ({
      ...itemA, item_id: `qa-${index + 1}`, name: `frame-${index + 1}.png`,
    }));
    mocks.api.workspace.mockResolvedValue({ ...workspace, total: items.length, items });
    mocks.api.detail.mockImplementation((_manifestId: string, itemId: string) => Promise.resolve({
      item: items.find((item) => item.item_id === itemId), annotation: { shapes: [] },
    }));
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("button", { name: /frame-1\.png/ });
    await user.click(within(screen.getByRole("navigation", { name: "工作流程" })).getByRole("button", { name: "審核" }));
    const gallery = within(screen.getByRole("region", { name: "審核圖庫" }));
    expect(gallery.getAllByRole("listitem")).toHaveLength(30);
    await user.click(screen.getByRole("button", { name: "下一頁" }));
    expect(gallery.getAllByRole("listitem")).toHaveLength(1);
    const opener = gallery.getByRole("button", { name: "詳細檢視 frame-31.png" });
    await user.click(opener);
    const dialog = within(screen.getByRole("dialog", { name: "詳細檢視 · frame-31.png" }));
    await user.click(dialog.getByRole("button", { name: "關閉詳細檢視" }));
    expect(gallery.getAllByRole("listitem")).toHaveLength(1);
    expect(opener).toHaveFocus();
    expect(opener).toHaveAttribute("aria-current", "true");
    expect(screen.getByRole("button", { name: "下一頁" })).toBeDisabled();
  });

  it("Studio continues inside the score queue even if a different class has a matching score", async () => {
    const scored = (label: string, score: number) => ({ label, score, shape_type: "rectangle", points: [[1,1],[8,8]] });
    const items = [itemA,
      { ...itemB, labels: ["scratch", "dent"], shapes: [scored("scratch", .85), scored("dent", .45)] },
      { ...itemB, item_id: "img-c", name: "panel-c.png", labels: ["scratch"], shapes: [scored("scratch", .52)] },
    ];
    mocks.api.workspace.mockResolvedValue({ ...workspace, total: 3, items });
    mocks.api.detail.mockImplementation(async (_manifestId: string, id: string) => ({
      ...opened, item: items.find(item => item.item_id === id), annotation: { shapes: [] },
    }));
    render(<App />);
    const explore = await screen.findByRole("button", { name: "探索" });
    await waitFor(() => expect(explore).toBeEnabled());
    fireEvent.click(explore);
    expect(explore).toHaveAttribute("aria-pressed", "true");
    const mode = await screen.findByRole("combobox", { name: "物件模型分數" });
    await waitFor(() => expect(mode).toBeEnabled());
    fireEvent.change(mode, { target: { value: "range" } });
    fireEvent.change(screen.getByLabelText("物件類別篩選"), { target: { value: "scratch" } });
    expect(screen.getByText("1 張符合條件")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "標注最後 1 張" }));
    await waitFor(() => expect(screen.getByRole("button", { name: /panel-c\.png/ })).toHaveAttribute("aria-current", "true"));
    expect(mode).toHaveValue("range");
    expect(screen.getByLabelText("物件類別篩選")).toHaveValue("scratch");
  });

  it("resumes the first pending image and advances to the next unclassified image", async () => {
    const itemC = { ...itemB, item_id: "img-c", name: "panel-c.png" };
    const items = [itemA, itemB, itemC];
    mocks.api.workspace.mockResolvedValue({ ...workspace, total: 3, pending: 2, items });
    mocks.api.detail.mockImplementation((_manifestId: string, itemId: string) => Promise.resolve({
      item: items.find((item) => item.item_id === itemId), annotation: { shapes: [] },
    }));
    render(<App />);
    const user = userEvent.setup();
    const search = await screen.findByRole("textbox", { name: "搜尋影像名稱或資料夾" });
    await user.type(search, "panel-a");
    await user.click(screen.getByRole("button", { name: "繼續標注（2）" }));
    expect(search).toHaveValue("");
    expect(screen.getByRole("button", { name: /panel-b\.png/ })).toHaveAttribute("aria-current", "true");
    const classification = screen.getByRole("combobox", { name: "分類結果" });
    await waitFor(() => expect(classification).toBeEnabled());
    await user.selectOptions(classification, "NG");
    expect(mocks.api.saveClassification).toHaveBeenCalledWith("demo", "img-b", "NG");
    expect(screen.getByRole("button", { name: /panel-c\.png/ })).toHaveAttribute("aria-current", "true");
  });

  it("starts the next image request while its details are still pending and gates classification", async () => {
    let resolveItemBDetail!: (value: { item: typeof itemB; annotation: { version: string; shapes: never[] } }) => void;
    const itemBDetail = new Promise<{ item: typeof itemB; annotation: { version: string; shapes: never[] } }>((resolve) => {
      resolveItemBDetail = resolve;
    });
    mocks.api.detail.mockImplementation((_manifestId: string, itemId: string) => itemId === "img-b"
      ? itemBDetail
      : Promise.resolve({ item: itemA, annotation: { version: "2.4.0", shapes: [] } }));

    render(<App />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: /panel-b\.png/ }));
    await waitFor(() => expect(mocks.api.detail).toHaveBeenCalledWith("demo", "img-b", expect.any(AbortSignal)));
    expect(mocks.loadImageUrl).toHaveBeenCalledWith("demo", "img-b");

    const classification = screen.getByRole("combobox", { name: "分類結果" });
    expect(classification).toBeDisabled();
    expect(screen.getByRole("button", { name: "NG" })).toBeDisabled();
    await user.click(screen.getByRole("checkbox", { name: "分類後開啟下一張" }));

    await act(async () => {
      resolveItemBDetail({ item: itemB, annotation: { version: "2.4.0", shapes: [] } });
    });

    await waitFor(() => expect(classification).toBeEnabled());
    await user.selectOptions(classification, "NG");
    await waitFor(() => expect(mocks.api.saveClassification).toHaveBeenCalledWith("demo", "img-b", "NG"));
    expect(classification).toHaveValue("NG");
  });

  it("releases a prepared image and reports the detail error if its annotation cannot load", async () => {
    let rejectItemBDetail!: (reason: Error) => void;
    const itemBDetail = new Promise<never>((_resolve, reject) => {
      rejectItemBDetail = reject;
    });
    mocks.api.detail.mockImplementation((_manifestId: string, itemId: string) => itemId === "img-b"
      ? itemBDetail
      : Promise.resolve({ item: itemA, annotation: { version: "2.4.0", shapes: [] } }));
    mocks.loadImageUrl.mockImplementation((_manifestId: string, itemId: string) => Promise.resolve(`blob:${itemId}`));
    const revoke = vi.spyOn(URL, "revokeObjectURL");

    try {
      render(<App />);
      await userEvent.setup().click(await screen.findByRole("button", { name: /panel-b\.png/ }));
      expect(mocks.loadImageUrl).toHaveBeenCalledWith("demo", "img-b");
      await act(async () => { rejectItemBDetail(new Error("無法讀取這張影像的標注資料")); });
      expect(screen.getByRole("alert")).toHaveTextContent("無法讀取這張影像的標注資料");
      expect(revoke).toHaveBeenCalledWith("blob:img-b");
    } finally {
      revoke.mockRestore();
    }
  });

  it("MSK-03A identifies the affected image and formats and blocks legacy partial export", async () => {
    localStorage.setItem("annotation-export-options", JSON.stringify({ policy: "streamlit" }));
    mocks.api.exportPreview.mockResolvedValue({
      total_items: 2, included_items: 1, negative_items: 0, excluded_items: 1, confirmation_items: 0,
      excluded_by_reason: { unsupported_mask: 1 }, excluded_examples: [], revision: initialRevision,
      mask_conflicts: [{ name: "mixed.png", item_id: "img-b", formats: ["coco_json", "yolo_txt"] }],
    });
    render(<App />);
    await screen.findByRole("heading", { name: "標注工作台" });
    const exportTab = within(screen.getByRole("navigation", { name: "工作流程" })).getByRole("button", { name: /匯出/ });
    await waitFor(() => expect(exportTab).toBeEnabled());
    fireEvent.click(exportTab);
    expect(await screen.findByText(/mixed.png.*COCO JSON.*YOLO txt/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /檢查並開始匯出/ })).toBeDisabled();
    expect(screen.queryByLabelText("允許部分匯出")).toBeNull();
    expect(mocks.api.export).not.toHaveBeenCalled();
  });

  it("gates partial export on both explicit opt-in and review confirmation", async () => {
    vi.stubEnv("MODE", "full-workflow");
    localStorage.setItem("annotation-export-options", JSON.stringify({ policy: "qualified" }));
    render(<App />);
    await screen.findByRole("heading", { name: "標注工作台" });
    const stages = within(screen.getByRole("navigation", { name: "工作流程" }));
    const exportTab = stages.getByRole("button", { name: /匯出/ });
    await waitFor(() => expect(exportTab).toBeEnabled());
    fireEvent.click(exportTab);
    await screen.findByRole("heading", { name: "匯出資料" });
    fireEvent.change(screen.getByLabelText("資料夾路徑"), { target: { value: "C:\\exports" } });
    fireEvent.click(await screen.findByLabelText("允許部分匯出"));
    fireEvent.click(screen.getByRole("button", { name: /檢查並開始匯出/ }));
    expect(mocks.api.export).not.toHaveBeenCalled();
    expect(screen.getByText(/尚未確認審核完成/)).toBeInTheDocument();

    fireEvent.click(stages.getByRole("button", { name: /審核/ }));
    fireEvent.click(await screen.findByLabelText("我已完成必要抽查與異常處理"));
    fireEvent.click(stages.getByRole("button", { name: /匯出/ }));
    await screen.findByText("只匯出符合條件的 1 張");
    fireEvent.click(await screen.findByRole("button", { name: /檢查並開始匯出/ }));
    await waitFor(() => expect(mocks.api.export).toHaveBeenCalledWith("demo", expect.objectContaining({
      export_dir: "C:\\exports", allow_partial: true, scope_revision: "a".repeat(64),
    })));
  });
});
