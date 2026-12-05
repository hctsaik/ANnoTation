import { useState } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ExternalToolControls } from "./ExternalToolControls";

const mocks = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("./api", () => ({ request: mocks.request }));

const current = {
  active: true, has_session: true, enhanced: false, image_count: 2, synced: 0, conflicts: 0,
  errors: 0, working_folder: "/app/session",
};

function Fixture({ disabled = false, onRefresh = () => {} }: { disabled?: boolean; onRefresh?: () => void }) {
  const [tool, setTool] = useState("x-anylabeling");
  const [executable, setExecutable] = useState("");
  return <ExternalToolControls manifestId="dataset" tool={tool} executable={executable} disabled={disabled}
    onToolChange={setTool} onExecutableChange={setExecutable} onRefresh={onRefresh} />;
}

beforeEach(() => {
  localStorage.clear();
  mocks.request.mockReset();
  mocks.request.mockImplementation(async (path: string) => path === "/api/external-tools"
    ? { paths: { "x-anylabeling": "/apps/xanylabeling", labelme: "/apps/labelme" } }
    : current);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("external annotation tool controls", () => {
  it("restores a different saved executable for each selected tool and persists changes", async () => {
    await act(async () => { render(<Fixture />); });
    const field = screen.getByLabelText("工具執行檔（選填）");
    expect(field).toHaveValue("/apps/xanylabeling");
    fireEvent.change(screen.getByLabelText("外部標注工具"), { target: { value: "labelme" } });
    expect(field).toHaveValue("/apps/labelme");
    fireEvent.change(field, { target: { value: "/opt/labelme" } });
    mocks.request.mockResolvedValueOnce({ paths: { "x-anylabeling": "/apps/xanylabeling", labelme: "/opt/labelme" } });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "儲存工具路徑" })); });
    expect(mocks.request).toHaveBeenLastCalledWith("/api/external-tools", {
      method: "PUT", body: JSON.stringify({ tool: "labelme", executable: "/opt/labelme" }),
    });
    expect(field).toHaveValue("/opt/labelme");
  });

  it("syncs an open folder at the configured interval and pauses while editing", async () => {
    vi.useFakeTimers();
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const onRefresh = vi.fn();
    const { rerender } = render(<Fixture onRefresh={onRefresh} />);
    await act(async () => {});
    fireEvent.change(screen.getByLabelText("掃描間隔（秒）"), { target: { value: "5" } });
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(mocks.request).toHaveBeenLastCalledWith("/api/manifests/dataset/external-tool-session", {
      method: "POST", body: JSON.stringify({ action: "sync" }),
    });
    expect(onRefresh).toHaveBeenCalledTimes(1);
    rerender(<Fixture onRefresh={onRefresh} disabled />);
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });
});
