import { afterEach, describe, expect, it, vi } from "vitest";
import { openSegmentation } from "./segmentationHandoff";

vi.mock("./host", () => ({ isNativeAppHost: () => true }));

describe("Segmentation handoff timing", () => {
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  it("keeps its ticket until the NativeApp host's 120-second deadline", async () => {
    vi.useFakeTimers();
    const parent = { postMessage: vi.fn() };
    vi.stubGlobal("parent", parent);
    const task = { taskId: "ticket", manifestId: "dataset", itemId: "image", originalName: "test.png", transferName: "test.png" };
    const pending = openSegmentation(task, new Blob(["image"], { type: "image/png" }), { shapes: [] });
    let outcome = "pending";
    void pending.then(() => { outcome = "resolved"; }, () => { outcome = "rejected"; });
    await vi.advanceTimersByTimeAsync(120000);
    expect(outcome).toBe("pending");
    window.dispatchEvent(new MessageEvent("message", {
      source: parent as unknown as Window, origin: "null",
      data: { type: "NATIVEAPP_SEGMENTATION_OPEN_RESULT", taskId: "ticket", ok: true },
    }));
    await expect(pending).resolves.toBeUndefined();
    expect(parent.postMessage).toHaveBeenCalledOnce();
  });
});
