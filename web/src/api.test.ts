import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, loadImageUrl, loadVersionedImageUrl } from "./api";

const imageRevision = "f".repeat(64);
const first = "a".repeat(64);
const second = "b".repeat(64);
const third = "c".repeat(64);
const annotation = { shapes: [], flags: { inspected: true }, vendor: { lot: 7 } };
const itemPath = "/api/manifests/inspection/items/panel";
const calls = vi.fn<typeof fetch>();

describe("conditional annotation requests", () => {
  beforeEach(() => {
    calls.mockReset();
    vi.stubGlobal("fetch", (path: string, init?: RequestInit) =>
      path === "/api/session" ? Promise.resolve(Response.json({ token: "test-session" })) : calls(path, init));
  });
  afterEach(() => vi.unstubAllGlobals());

  it("UI-04A forwards cancellation to the image fetch and never publishes an aborted blob", async () => {
    const createObjectURL = vi.fn(() => "blob:aborted");
    vi.stubGlobal("URL", Object.assign(class extends URL {}, { createObjectURL }));
    const controller = new AbortController();
    calls.mockImplementationOnce(async () => {
      controller.abort();
      return new Response("late image");
    });
    await expect(loadImageUrl("inspection", "panel", controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(calls.mock.calls[0][1]?.signal).toBe(controller.signal);
    expect(createObjectURL).not.toHaveBeenCalled();
  });

  it("UI-04A reads the source revision from the same image response without another detail request", async () => {
    const createObjectURL = vi.fn(() => "blob:versioned");
    vi.stubGlobal("URL", Object.assign(class extends URL {}, { createObjectURL }));
    const { signal } = new AbortController();
    calls.mockResolvedValueOnce(new Response("preview", { headers: { "X-Image-Revision": imageRevision } }));
    await expect(loadVersionedImageUrl("inspection", "panel", signal)).resolves.toEqual({
      url: "blob:versioned", imageRevision,
    });
    expect(calls).toHaveBeenCalledExactlyOnceWith(itemPath + "/image", expect.objectContaining({ signal }));
    expect(createObjectURL).toHaveBeenCalledTimes(1);
  });

  it("GEO-01A binds the selected index to the current revision, without unversioned retries", async () => {
    calls.mockResolvedValueOnce(Response.json({ error: "檔案已變更" }, { status: 409 }));
    await expect(api.prepareSegmentationHandoff("inspection", "panel", 1, second)).rejects.toMatchObject({ status: 409 });
    const [path, init] = calls.mock.calls[0];
    expect(path).toBe(itemPath + "/segmentation-handoff");
    expect(new Headers(init?.headers).get("If-Match")).toBe(`"${second}"`);
    expect(JSON.parse(String(init?.body))).toEqual({ selected_shape_index: 1 });
    await expect(api.prepareSegmentationHandoff("inspection", "panel", null, "")).rejects.toThrow(/版本/);
    expect(calls).toHaveBeenCalledTimes(1);
  });

  it("MSK-03B counts UTF-8 request bytes before sending and accepts the exact limit", async () => {
    const body = { shapes: [{ label: "瑕疵", shape_type: "mask", points: [[0, 0], [0, 0]], mask: "" }] };
    const remaining = 10 * 1024 * 1024 - new TextEncoder().encode(JSON.stringify(body)).length;
    body.shapes[0].mask = "A".repeat(remaining + 1);
    expect(JSON.stringify(body).length).toBeLessThan(10 * 1024 * 1024);
    await expect(api.saveAnnotation("inspection", "panel", body, first)).rejects.toMatchObject({ status: 413 });
    expect(calls).not.toHaveBeenCalled();
    body.shapes[0].mask = "A".repeat(remaining);
    calls.mockResolvedValueOnce(Response.json({ saved: true, revision: second, shape_count: 1 }));
    await expect(api.saveAnnotation("inspection", "panel", body, first)).resolves.toMatchObject({ saved: true });
    expect(calls).toHaveBeenCalledOnce();
  });

  it("REV-01B uses a conditional action request separate from legacy reviews", async () => {
    await expect(api.decide("inspection", "panel", "verify", "")).rejects.toThrow(/版本/);
    expect(calls).not.toHaveBeenCalled();
    calls.mockResolvedValueOnce(Response.json({ item_id: "panel", work_revision: second,
      status: "approved", work_state: "verified", review_negative: true }));
    const result = await api.decide("inspection", "panel", "verify", first, "ok");
    expect(result.work_revision).toBe(second);
    const [url, init] = calls.mock.calls[0];
    expect(url).toBe(itemPath + "/review");
    expect(init?.method).toBe("PUT");
    expect(JSON.parse(String(init?.body))).toEqual({ action: "verify", expected_work_revision: first, comment: "ok" });
    calls.mockResolvedValueOnce(Response.json({ error: "expired" }, { status: 409 }));
    await expect(api.decide("inspection", "panel", "flag", first)).rejects.toMatchObject({ status: 409 });
    expect(calls).toHaveBeenCalledTimes(2);
  });

  it("uses the detail revision and then the saved revision without changing the LabelMe body", async () => {
    calls.mockResolvedValueOnce(Response.json({
      item: { item_id: "panel" }, annotation, image_revision: imageRevision, revision: first,
    })).mockResolvedValueOnce(Response.json({ saved: true, shape_count: 0, revision: second }))
      .mockResolvedValueOnce(Response.json({ saved: true, shape_count: 0, revision: third }));
    const detail = await api.detail("inspection", "panel");
    expect(detail.image_revision).toBe(imageRevision);
    expect(detail.revision).toBe(first);
    const saved = await api.saveAnnotation("inspection", "panel", detail.annotation, detail.revision);
    expect(saved.revision).toBe(second);
    const edited = { ...annotation, flags: { inspected: false } };
    expect((await api.saveAnnotation("inspection", "panel", edited, saved.revision)).revision).toBe(third);
    expect(calls).toHaveBeenCalledTimes(3);
    expect(calls.mock.calls[0][0]).toBe(itemPath);
    for (const [index, expected, body] of [[1, first, annotation], [2, second, edited]] as const) {
      const [url, init] = calls.mock.calls[index];
      expect(url).toBe(itemPath + "/annotation");
      expect(init?.method).toBe("PUT");
      const headers = new Headers(init?.headers);
      expect(headers.get("If-Match")).toBe(`"${expected}"`);
      expect(headers.get("X-Annotation-Token")).toBe("test-session");
      expect(headers.get("Content-Type")).toBe("application/json");
      expect(init?.body).toBe(JSON.stringify(body));
    }
  });

  it.each([
    [409, '{"error":"外部檔案已變更"}', "外部檔案已變更"],
    [500, '{"error":"磁碟空間不足"}', "磁碟空間不足"],
    [502, "Bad Gateway", "請求失敗（502）"],
    [503, "null", "請求失敗（503）"],
    [504, "", "請求失敗（504）"],
  ] as const)("preserves HTTP %i and never retries without a version", async (status, body, message) => {
    calls.mockResolvedValueOnce(new Response(body, { status }));
    await expect(api.saveAnnotation("inspection", "panel", annotation, first)).rejects.toMatchObject({ status, message });
    expect(calls).toHaveBeenCalledTimes(1);
    expect(new Headers(calls.mock.calls[0][1]?.headers).get("If-Match")).toBe(`"${first}"`);
  });

  it("refuses to send a save without a valid revision", async () => {
    for (const revision of ["", "*", "undefined", `"${first}"`]) {
      await expect(api.saveAnnotation("inspection", "panel", annotation, revision)).rejects.toThrow(/版本/);
    }
    expect(calls).not.toHaveBeenCalled();
  });

  it("does not confirm a save that lacks the new revision", async () => {
    calls.mockResolvedValueOnce(Response.json({ saved: true, shape_count: 0 }));
    await expect(api.saveAnnotation("inspection", "panel", annotation, first)).rejects.toThrow(/版本/);
    expect(calls).toHaveBeenCalledTimes(1);
  });
});
