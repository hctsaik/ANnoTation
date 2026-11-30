import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CimServicePanel } from "./CimServicePanel";

const { request } = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("./api", () => ({ request }));

describe("CIM Service workspace", () => {
  beforeEach(() => request.mockReset());

  it("only sends after explicit submission and refreshes the manifest-scoped attempt history", async () => {
    const user = userEvent.setup();
    request.mockResolvedValueOnce({ attempts: [] }).mockResolvedValueOnce({ mode: "done", ok_count: 2, failed_count: 0 }).mockResolvedValueOnce({
      attempts: [{ attempt_id: "record", submit_id: "batch", dataset_id: "demo-A", status: "ok", ok_count: 2, failed_count: 0, started_at: "2026-11-30T05:00:00Z" }],
    });

    render(<CimServicePanel manifestId="demo" manifestName="Synthetic dataset" />);
    await screen.findByText("本資料集尚無同步紀錄。");
    const submit = screen.getByRole("button", { name: "送出標注至 Service" });
    expect(submit).toBeDisabled();
    await user.type(screen.getByRole("textbox", { name: "Service URL" }), "https://example.invalid");
    await user.type(screen.getByRole("textbox", { name: "NT Account" }), "tester");
    const dataset = screen.getByRole("textbox", { name: "遠端資料集 ID" });
    await user.clear(dataset);
    await user.type(dataset, "demo-A");
    await user.selectOptions(screen.getByRole("combobox", { name: "訓練格式" }), "yolo_txt");
    expect(request).toHaveBeenCalledTimes(1);
    await user.click(submit);
    expect(request).toHaveBeenNthCalledWith(2, "/api/manifests/demo/cim-sync", expect.objectContaining({ method: "POST" }));
    expect(JSON.parse(request.mock.calls[1][1].body)).toMatchObject({ dataset_id: "demo-A", export_format: "yolo_txt", scope: "partial", nt_account: "tester" });
    await screen.findByText("demo-A");
    expect(screen.getByRole("status")).toHaveTextContent("2 張成功");
  });

  it("downloads from the connection that produced the selected result and explicitly opens its imported manifest", async () => {
    const user = userEvent.setup();
    const onManifestCreated = vi.fn();
    const manifest = { manifest_id: "received", name: "CIM · batch-1", item_count: 4 };
    request.mockResolvedValueOnce({ total: 2, page: 1, page_size: 20, items: [
      { submit_id: "batch-1", status: "success", dataset_id: "good" }, { submit_id: "batch-2", status: "failed", dataset_id: "bad" },
    ] }).mockResolvedValueOnce({ submit_id: "batch-1", extract_dir: "/tmp/synthetic-archive", manifest });

    render(<CimServicePanel manifestId="" onManifestCreated={onManifestCreated} />);
    await user.click(screen.getByRole("button", { name: "上傳批次紀錄" }));
    const url = screen.getByRole("textbox", { name: "Service URL" });
    await user.type(url, "https://source.invalid");
    await user.click(screen.getByRole("button", { name: "查詢上傳批次" }));
    await screen.findByText("good");
    expect(screen.getByRole("button", { name: "重新下載 batch-2" })).toBeDisabled();
    await user.clear(url);
    await user.type(url, "https://other.invalid");
    await user.click(screen.getByRole("button", { name: "重新下載 batch-1" }));
    expect(JSON.parse(request.mock.calls[1][1].body)).toEqual({ service_url: "https://source.invalid", nt_account: "", submit_id: "batch-1" });
    const receipt = await screen.findByRole("status");
    expect(receipt).toHaveTextContent("已匯入 4 張影像");
    expect(onManifestCreated).not.toHaveBeenCalled();
    await user.click(within(receipt).getByRole("button", { name: "開啟下載的資料集" }));
    await waitFor(() => expect(onManifestCreated).toHaveBeenCalledWith(manifest));
  });
});
