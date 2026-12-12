import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import App from "./App";
import type { ModelPreview } from "./modelPreview";

const mocks = vi.hoisted(() => ({
  api: {
    directoryPickerAvailable: vi.fn(),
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
    saveClassification: vi.fn(),
    previewModel: vi.fn(),
    applyModel: vi.fn(),
    uploadLocalModel: vi.fn(),
    launchTool: vi.fn(),
    export: vi.fn(),
    labels: vi.fn(),
    labelAction: vi.fn(),
  },
  loadImageUrl: vi.fn(),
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
  request: vi.fn((path: string) => Promise.resolve(path === "/api/external-tools" ? { paths: {} } : { has_session: false, active: false })),
}));
vi.mock("./host", () => ({
  isDesktopHost: () => mocks.desktopHost,
  isNativeAppHost: () => mocks.nativeAppHost,
  supportsNativeFolderPicker: () => mocks.desktopHost || mocks.nativeAppHost,
  pickDirectory: mocks.pickDirectory,
  pickExecutable: mocks.pickExecutable,
  pickModelFile: mocks.pickModelFile,
  pickPythonScript: mocks.pickPythonScript,
}));

const manifest = { manifest_id: "demo", name: "Inspection set", source_type: "folder", created_at: "2026-01-01", item_count: 2 };
const itemA = { item_id: "img-a", name: "panel-a.png", image_url: "image", width: 40, height: 30, has_annotation: true, has_bbox: true, has_classification: true, classification: "OK", shape_count: 1, labels: ["scratch"], review_status: "pending" as const };
const itemB = { item_id: "img-b", name: "panel-b.png", image_url: "image", width: 40, height: 30, has_annotation: false, has_bbox: false, shape_count: 0, labels: [], review_status: "pending" as const };
const workspace = { manifest_id: "demo", manifest_name: "Inspection set", total: 2, annotated: 1, pending: 1, labels: ["scratch"], classification_labels: ["OK", "NG"], annotation_tool: "x-anylabeling", items: [itemA, itemB] };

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
    localStorage.clear();
    mocks.api.manifests.mockResolvedValue({ manifests: [manifest] });
    mocks.api.pendingLvHandoffs.mockResolvedValue({ handoffs: [] });
    mocks.api.workspace.mockResolvedValue(workspace);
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
  });

  it("restores a dataset and exposes the five workflow views", async () => {
    render(<App />);
    expect(await screen.findByRole("heading", { name: "標注工作台" })).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "目前資料集" })).toHaveDisplayValue("Inspection set · 2 張");
    const stages = within(screen.getByRole("navigation", { name: "工作流程" }));
    expect(stages.getByRole("button", { name: /資料集/ })).toBeInTheDocument();
    expect(stages.getByRole("button", { name: "分析" })).toBeInTheDocument();
    expect(stages.getByRole("button", { name: /審核/ })).toBeInTheDocument();
    expect(stages.getByRole("button", { name: /匯出/ })).toBeInTheDocument();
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

  it("uses the NativeApp bridge for folders and imports a local model through the same-origin API", async () => {
    mocks.nativeAppHost = true;
    mocks.pickDirectory
      .mockResolvedValueOnce({ grantId: "hostgrant_source", displayName: "Inspection source" })
      .mockResolvedValueOnce({ grantId: "hostgrant_export", displayName: "Inspection output" });
    mocks.api.previewLocalSource.mockResolvedValue({ total: 1, unreadable: 0, formats: {}, samples: [] });
    render(<App />);
    await screen.findByRole("heading", { name: "標注工作台" });
    const stages = within(screen.getByRole("navigation", { name: "工作流程" }));

    fireEvent.click(stages.getByRole("button", { name: /資料集/ }));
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

  it("launches the selected external annotation tool for the current image", async () => {
    render(<App />);
    await screen.findByRole("heading", { name: "標注工作台" });
    await screen.findByRole("button", { name: /panel-a\.png/ });
    fireEvent.click(screen.getByRole("tab", { name: "設定" }));
    fireEvent.change(screen.getByLabelText("外部標注工具"), { target: { value: "labelme" } });
    fireEvent.change(screen.getByLabelText("工具執行檔（選填）"), {
      target: { value: "D:\\Tools\\labelme.exe" },
    });

    fireEvent.click(await screen.findByRole("button", { name: /外部工具/ }));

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
      : { item: itemA, annotation: { version: "2.4.0", shapes: [rectangle] } });
    mocks.api.saveAnnotation.mockRejectedValueOnce(new Error("保存失敗")).mockResolvedValue({ saved: true, shape_count: 1 });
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
    }));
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
      : { item: itemA, annotation: { version: "2.4.0", shapes: [rectangle] } });
    mocks.api.saveAnnotation.mockRejectedValueOnce(new Error("保存失敗")).mockResolvedValue({ saved: true, shape_count: 1 });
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
    }));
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
    await screen.findByRole("heading", { name: "標注工作台" });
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
    fireEvent.change(screen.getByRole("combobox", { name: "影像篩選" }), { target: { value: "annotated" } });
    fireEvent.change(screen.getByRole("combobox", { name: "分類篩選" }), { target: { value: "NG" } });
    fireEvent.change(screen.getByRole("combobox", { name: "AI 信心度" }), { target: { value: "low" } });
    expect(screen.getByText("1 張符合條件")).toBeInTheDocument();
    expect(screen.getByText("1 / 1")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /panel-20\.png/ })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "清除" }));
    expect(screen.getByText("21 張符合條件")).toBeInTheDocument();
    expect(screen.getByText("1 / 2")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /panel-00\.png/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /panel-20\.png/ })).not.toBeInTheDocument();
  }, 10_000);

  it("filters the review queue by review state and annotation label", async () => {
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
    fireEvent.change(screen.getByRole("combobox", { name: "分類篩選" }), { target: { value: "OK" } });
    expect(screen.getByRole("button", { name: /panel-a\.png/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /panel-b\.png/ })).not.toBeInTheDocument();
    fireEvent.change(await screen.findByRole("combobox", { name: "分類結果" }), { target: { value: "NG" } });
    await waitFor(() => expect(mocks.api.saveClassification).toHaveBeenCalledWith("demo", "img-a", "NG"));
  });

  it("reviews in the default gallery, opens X-AnyLabeling explicitly, and returns to the same filter and image", async () => {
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
    await waitFor(() => expect(mocks.api.detail).toHaveBeenCalledWith("demo", "img-b"));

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
    await waitFor(() => expect(mocks.api.detail).toHaveBeenCalledWith("demo", "img-b"));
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

  it("gates partial export on both explicit opt-in and review confirmation", async () => {
    localStorage.setItem("annotation-export-options", JSON.stringify({ policy: "qualified" }));
    render(<App />);
    await screen.findByRole("heading", { name: "標注工作台" });
    const stages = within(screen.getByRole("navigation", { name: "工作流程" }));
    fireEvent.click(stages.getByRole("button", { name: /匯出/ }));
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
