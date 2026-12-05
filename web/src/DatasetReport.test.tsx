import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { DatasetReport } from "./DatasetReport";
import type { Item, Shape } from "./types";

const { request } = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("./api", () => ({ request: (path: string, options?: RequestInit) => request(path, options) }));

const reviewedAt = "2026-11-19T07:08:10Z";
const submittedAt = "2026-11-20T04:20:00Z";
const shape: Shape = { label: "scratch", shape_type: "rectangle", points: [[2, 3], [6, 8]] };
const items: Item[] = [
  { item_id: "first", image_url: "", name: "first.png", classification: "OK", shapes: [shape, shape],
    annotation_file_state: "present", review_status: "approved", reviewer: "operator A" },
  { item_id: "second", image_url: "", name: "second.png", relative_folder: "line A", shapes: [shape],
    annotation_file_state: "present", review_status: "rejected", reviewer: "operator B",
    review_comment: "請重畫", reviewed_at: reviewedAt },
  { item_id: "third", image_url: "", name: "third.png", classification: "NG", annotation_file_state: "empty",
    review_status: "pending" },
  { item_id: "fourth", image_url: "", name: "fourth.png", annotation_file_state: "missing" },
];

it("summarizes the selected dataset, review outcomes, and exact CIM history metadata", async () => {
  const user = userEvent.setup();
  request.mockResolvedValue({ attempts: [
    { attempt_id: "newest", dataset_id: "current-batch", started_at: submittedAt, status: "partial_fail",
      scope_count: 4, scope: "full", ok_count: 3, failed_count: 1, formats: ["coco_json", "yolo_txt"],
      system_name: "SMM", data_type: "Issue", nt_account: "deployed-operator" },
    { submit_id: "older", dataset_id: "previous-batch", status: "ok", ok_count: 1, failed_count: 0, formats: [] },
  ] });
  render(<DatasetReport manifestId="manifest/1" manifest={{
    manifest_id: "manifest/1", name: "Inspection fixture", source_type: "folder", created_at: reviewedAt, item_count: 4,
  }} active items={items} entries={[{ export_id: "export", format: "CSV", item_count: 2, created_at: reviewedAt }]}
  busy={false} onReveal={vi.fn()} />);

  expect(screen.getByText("Inspection fixture", { exact: false })).toBeVisible();
  const totals = within(screen.getByLabelText("資料集進度"));
  expect(totals.getByText("總圖數").nextElementSibling).toHaveTextContent("4");
  expect(totals.getByText("含物件標注").nextElementSibling).toHaveTextContent("2 / 4");
  expect(totals.getByText("已分類").nextElementSibling).toHaveTextContent("2 / 4");
  expect(totals.getByText("匯出次數").nextElementSibling).toHaveTextContent("1");
  expect(totals.getByRole("progressbar", { name: "分類完成度" })).toHaveAttribute("max", "4");

  const qa = within(screen.getByLabelText("審核狀態統計"));
  expect(qa.getByText("核准").nextElementSibling).toHaveTextContent("1");
  expect(qa.getByText("退回").nextElementSibling).toHaveTextContent("1");
  expect(qa.getByText("待審").nextElementSibling).toHaveTextContent("2");
  await user.click(screen.getByText("退回備註（1 筆）"));
  const note = screen.getByText("line A/second.png").closest("li");
  expect(note).toHaveTextContent("請重畫");
  expect(note?.querySelector("time")).toHaveAttribute("datetime", reviewedAt);
  expect(screen.getByRole("meter", { name: "scratch" })).toHaveAttribute("value", "3");

  const history = within(screen.getByRole("region", { name: "同步至 Service" }));
  await history.findByText("current-batch");
  expect(request).toHaveBeenCalledWith("/api/manifests/manifest%2F1/cim-sync", expect.objectContaining({ signal: expect.any(AbortSignal) }));
  const newest = history.getByText("current-batch").closest("li");
  expect(newest).toHaveTextContent("部分失敗");
  expect(newest).toHaveTextContent("SMM / Issue");
  expect(newest).toHaveTextContent("deployed-operator");
  expect(newest).toHaveTextContent("全部影像");
  expect(newest).toHaveTextContent("3 / 4");
  expect(newest).toHaveTextContent("COCO JSON、YOLO TXT");
  expect(newest?.querySelector("time")).toHaveAttribute("datetime", submittedAt);
  expect(history.getByText("previous-batch")).not.toBeVisible();
  await user.click(history.getByText("較早的同步紀錄（1 筆）"));
  expect(history.getByText("previous-batch")).toBeVisible();
});
