import { expect, test, type Page } from "@playwright/test";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const repository = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const dist = process.env.ANNOTATION_E2E_WEB_DIST || resolve(repository, "web/dist");
const python = process.env.ANNOTATION_PYTHON || (process.platform === "win32" ? "py" : "python3");
const version = !process.env.ANNOTATION_PYTHON && process.platform === "win32" ? ["-3.14"] : [];
const execute = promisify(execFile);

const fixture = `
import sys
try:
    import cv2
    import numpy as np
except ImportError:
    sys.exit(12)
scale = int(sys.argv[2]) if len(sys.argv) > 2 else 1
size = (80 * scale, 56 * scale)
writer = cv2.VideoWriter(sys.argv[1], cv2.VideoWriter_fourcc(*'MJPG'), 12, size)
if not writer.isOpened():
    sys.exit(12)
for index in range(9):
    image = np.zeros((56, 80, 3), dtype=np.uint8)
    x = (18 if scale == 1 else 10) + index * 2
    cv2.rectangle(image, (x, 14), (x + 23, 38), (210, 200, 215), -1)
    cv2.circle(image, (x + 8, 23), 3, (25, 20, 30), -1)
    cv2.line(image, (x + 12, 30), (x + 18, 20), (40, 35, 25), 2)
    writer.write(image if scale == 1 else cv2.resize(image, size))
writer.release()
`;

async function openAssetQueue(page: Page) {
  await page.getByRole("navigation", { name: "工作流程" }).getByRole("button", { name: "資料集" }).click();
  await page.getByRole("button", { name: "統一標注佇列" }).click();
  return page.getByRole("region", { name: "資產佇列" });
}

async function openVideoFromFolder(page: Page, input: string) {
  const queue = await openAssetQueue(page);
  await queue.getByLabel("資料夾路徑").fill(dirname(input));
  await queue.getByRole("button", { name: "掃描資料夾" }).click();
  await queue.getByRole("button", { name: `開啟 ${basename(input)}`, exact: true }).click();
}

async function annotationHeaders(page: Page, origin: string) {
  const response = await page.request.get(`${origin}/api/session`);
  await expect(response).toBeOK();
  const { token } = await response.json();
  return { "X-Annotation-Token": token };
}

test("tracks and repairs a local video, exports portable files, and fits a narrow screen", async ({ page }) => {
  test.setTimeout(60_000);
  page.setDefaultTimeout(12_000);
  const root = await mkdtemp(join(tmpdir(), "annotation-browser-video-"));
  const input = join(root, "sample mover.avi");
  const output = join(root, "exports");
  let service: ReturnType<typeof spawn> | undefined;
  try {
    try {
      await execute(python, [...version, "-c", fixture, input], { timeout: 15_000 });
    } catch (reason) {
      if ((reason as { code?: number }).code === 12) test.skip(true, "OpenCV with MJPEG encoding is optional");
      throw reason;
    }
    const original = await readFile(input);
    await mkdir(output);
    service = spawn(python, [...version, "-m", "annotation_web.server", "--port", "0", "--web-dir", dist, "--app-data-dir", join(root, "app data")], {
      cwd: repository, stdio: ["ignore", "pipe", "inherit"],
    });
    const lines = createInterface({ input: service.stdout! });
    const [line] = await once(lines, "line");
    const { port } = JSON.parse(line);
    await page.goto(`http://127.0.0.1:${port}`);
    await openVideoFromFolder(page, input);
    const panel = page.getByRole("region", { name: "影片追蹤" });
    await expect(panel.getByRole("heading", { name: "sample mover.avi" })).toBeVisible();
    await panel.getByRole("button", { name: "正向播放" }).click();
    await expect(panel.getByLabel("影格編號")).toHaveValue("9");
    await expect(panel.getByRole("button", { name: "暫停播放" })).toBeDisabled();
    await panel.getByRole("button", { name: "反向播放" }).click();
    await expect(panel.getByLabel("影格編號")).toHaveValue("1");
    await expect(panel.getByRole("button", { name: "暫停播放" })).toBeDisabled();
    await panel.getByLabel("影格編號").fill("5");
    await panel.getByRole("button", { name: "前往" }).click();
    const canvas = panel.getByLabel("圖片與標注框");
    await expect(canvas).toBeVisible();
    await canvas.scrollIntoViewIfNeeded();
    await expect.poll(() => canvas.evaluate((node: HTMLCanvasElement) => node.getContext("2d")?.getImageData(5, 5, 1, 1).data[3])).toBe(255);
    const bounds = (await canvas.boundingBox())!;
    await page.mouse.move(bounds.x + bounds.width * .325, bounds.y + bounds.height * .25);
    await page.mouse.down();
    await page.mouse.move(bounds.x + bounds.width * .61, bounds.y + bounds.height * .68);
    await page.mouse.up();
    await expect(panel.getByText("尚未儲存")).toBeVisible();
    await panel.getByRole("button", { name: "正向播放" }).click();
    await expect(panel.getByLabel("影格編號")).toHaveValue("9");
    await panel.getByRole("button", { name: "第 5 格 人工" }).click();
    await expect(panel.getByLabel("第 1 個框選類別")).toHaveValue("物件");
    await panel.getByLabel("向前格數").fill("2");
    await panel.getByLabel("向後格數").fill("2");
    const autoOpenClip = panel.getByLabel("追蹤完成後以 X-AnyLabeling 開啟整段");
    await expect(autoOpenClip).toBeChecked();
    await autoOpenClip.uncheck();
    await panel.getByRole("button", { name: "開始追蹤" }).click();
    await expect(panel.getByText(/追蹤完成 · 已處理 4 格/)).toBeVisible();
    await expect(panel.getByRole("heading", { name: "已標注影格 · 5 格" })).toBeVisible();
    await panel.getByRole("button", { name: "第 7 格 追蹤" }).click();
    await expect(panel.getByLabel("第 1 個框選類別")).toHaveValue("物件");
    await expect(panel.getByText(/平均追蹤信心度 \d+\.\d%/)).toBeVisible();
    await panel.getByLabel("播放範圍").selectOption("annotated");
    await expect(panel.getByRole("button", { name: "下一格" })).toBeDisabled();
    await panel.getByRole("button", { name: "反向播放" }).click();
    await expect(panel.getByLabel("影格編號")).toHaveValue("3");
    await expect(panel.getByRole("button", { name: "暫停播放" })).toBeDisabled();
    await panel.getByLabel("影格編號").fill("1");
    await panel.getByRole("button", { name: "前往" }).click();
    await panel.getByRole("button", { name: "下一格" }).click();
    await expect(panel.getByLabel("影格編號")).toHaveValue("3");
    await panel.getByRole("button", { name: "正向播放" }).click();
    await expect(panel.getByLabel("影格編號")).toHaveValue("7");
    await expect(panel.getByRole("button", { name: "暫停播放" })).toBeDisabled();
    await panel.getByLabel("播放範圍").selectOption("all");
    await expect(panel.getByRole("button", { name: "下一格" })).toBeEnabled();
    await panel.getByRole("button", { name: "採用目前的框" }).click();
    await expect(panel.getByRole("button", { name: "第 7 格 人工" })).toBeVisible();

    await panel.getByLabel("影片標注匯出格式").selectOption("labelme");
    await panel.getByLabel("影片匯出資料夾").fill(output);
    await panel.getByRole("button", { name: "匯出標注與影格" }).click();
    await expect(panel.getByText(/已匯出 5 格至/)).toBeVisible();
    const [folder] = await readdir(output);
    const annotation = JSON.parse(await readFile(join(output, folder, "frame_000004.json"), "utf8"));
    expect(annotation.imagePath).toBe("frames/frame_000004.jpg");
    expect((await readFile(join(output, folder, annotation.imagePath))).subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
    expect(await readFile(input)).toEqual(original);

    await panel.getByText("精確校正座標", { exact: true }).click();
    await panel.getByLabel("第 1 個框 x1", { exact: true }).fill("28");
    await panel.getByRole("button", { name: "套用座標到畫布" }).click();
    await expect(panel.getByText("尚未儲存")).toBeVisible();
    await panel.getByLabel("追蹤範圍單位").selectOption("seconds");
    await expect(panel.getByLabel("向前秒數")).toHaveAttribute("max", "60");
    await panel.getByRole("button", { name: "從此影格沿用上次設定重新追蹤" }).click();
    await expect(panel.getByText(/追蹤完成 · 已處理 4 格/)).toBeVisible();
    await expect(panel.getByRole("heading", { name: "已標注影格 · 7 格" })).toBeVisible();
    await expect(panel.getByLabel("第 1 個框 x1", { exact: true })).toHaveValue("28");

    await page.setViewportSize({ width: 390, height: 844 });
    await expect(panel).toBeVisible();
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow).toBeLessThanOrEqual(1);
    await page.setViewportSize({ width: 1440, height: 900 });

    const batch = join(root, "mixed assets");
    const imageGroup = join(batch, "still images");
    await mkdir(imageGroup, { recursive: true });
    await writeFile(join(batch, "next clip.avi"), original);
    await execute(python, [...version, "-c", "from PIL import Image\nimport sys\nfor path in sys.argv[1:]:\n    Image.new('RGB', (80, 56)).save(path)",
      join(imageGroup, "pending.png"), join(imageGroup, "remaining.png")]);
    const nav = page.getByRole("navigation", { name: "工作流程" });
    const queueTab = page.getByRole("button", { name: "統一標注佇列" });
    await queueTab.click();
    const queue = page.getByRole("region", { name: "資產佇列" });
    await queue.getByLabel("資料夾路徑").fill(batch);
    await queue.getByRole("button", { name: "掃描資料夾" }).click();
    await expect(queue.getByText("已掃描資料夾，新增 2 筆資產。")).toBeVisible();
    await queue.getByRole("button", { name: "掃描資料夾" }).click();
    await expect(queue.getByText("已掃描資料夾，新增 0 筆資產。")).toBeVisible();
    await queue.getByLabel("資產類型").selectOption("image");
    await queue.getByRole("button", { name: "開啟下一筆待標注" }).click();
    await expect(page.getByRole("button", { name: /pending\.png/ })).toHaveAttribute("aria-current", "true");
    const imageCanvas = page.getByRole("region", { name: "圖片標注編輯器" }).getByLabel("圖片與標注框");
    await expect(imageCanvas).toBeVisible();
    await expect.poll(() => imageCanvas.evaluate((node: HTMLCanvasElement) => node.getContext("2d")?.getImageData(5, 5, 1, 1).data[3])).toBe(255);
    const imageBounds = (await imageCanvas.boundingBox())!;
    await page.mouse.move(imageBounds.x + imageBounds.width * .2, imageBounds.y + imageBounds.height * .25);
    await page.mouse.down();
    await page.mouse.move(imageBounds.x + imageBounds.width * .7, imageBounds.y + imageBounds.height * .7);
    await page.mouse.up();
    await page.getByRole("button", { name: /保存標注/ }).click();
    await expect(page.getByText("已同步", { exact: true })).toBeVisible();
    await nav.getByRole("button", { name: "資料集", exact: true }).click();
    await queue.getByLabel("資產類型").selectOption("image");
    const imageRow = queue.getByRole("row").filter({ hasText: "still images" });
    await expect(queue.getByRole("row").filter({ hasText: "sample mover.avi" })).toHaveCount(0);
    await queue.getByRole("button", { name: "歸檔全部可備份（2）" }).click();
    await expect(queue.getByText(/其中 1 筆影像資料夾仍有待標注影像/)).toBeVisible();
    await queue.getByRole("button", { name: "確認全部歸檔" }).click();
    await expect(queue.getByText("已將 2 筆資產歸檔到本機。")).toBeVisible();
    await expect(imageRow.getByText("部分標注", { exact: true })).toBeVisible();
    await expect(imageRow.getByText("1 / 2", { exact: true })).toBeVisible();
    await imageRow.getByText("本機歸檔位置", { exact: true }).click();
    const archivedFolder = await imageRow.locator("code").innerText();
    expect(await readFile(join(archivedFolder, "images", "pending.png"))).toEqual(await readFile(join(imageGroup, "pending.png")));
    expect(await readFile(join(archivedFolder, "images", "pending.json"))).toEqual(await readFile(join(imageGroup, "pending.json")));
    expect(await readFile(join(archivedFolder, "images", "remaining.png"))).toEqual(await readFile(join(imageGroup, "remaining.png")));
    expect(await readdir(join(archivedFolder, "images"))).not.toContain("remaining.json");
    await queue.getByLabel("資產類型").selectOption("video");
    await expect(queue.getByRole("row").filter({ hasText: "sample mover.avi" }).getByText("已歸檔", { exact: true })).toBeVisible();
    await expect(queue.getByRole("button", { name: "在 X-AnyLabeling 開啟 next clip.avi 的起始片段" })).toBeEnabled();
    await queue.getByRole("button", { name: "開啟 next clip.avi", exact: true }).click();
    await expect(panel.getByRole("heading", { name: "next clip.avi" })).toBeVisible();
    await expect(panel.getByLabel("追蹤完成後以 X-AnyLabeling 開啟整段")).toBeChecked();
  } finally {
    if (service && service.exitCode === null && service.signalCode === null) {
      const exited = once(service, "exit");
      service.kill();
      await exited;
    }
    await rm(root, { recursive: true, force: true });
  }
});

test("opens a selected video through the local API with a folder-only NativeApp Host bridge", async ({ page }) => {
  const root = await mkdtemp(join(tmpdir(), "annotation-host-video-picker-"));
  const input = join(root, "chosen inspection.avi");
  let service: ReturnType<typeof spawn> | undefined;
  try {
    try {
      await execute(python, [...version, "-c", fixture, input], { timeout: 15_000 });
    } catch (reason) {
      if ((reason as { code?: number }).code === 12) test.skip(true, "OpenCV with MJPEG encoding is optional");
      throw reason;
    }
    const pickerFixture = `
import sys
from annotation_web import folder_picker, server

selected = sys.argv.pop(1)

def open_test_dialog(prompt, *, extensions=None, default_dir=None):
    if extensions == folder_picker.VIDEO_SUFFIXES:
        return [sys.executable, "-c", "import sys; print(sys.argv[1])", selected], None
    return None

folder_picker._dialog_command = open_test_dialog
server.main()
`;
    service = spawn(python, [...version, "-c", pickerFixture, input, "--port", "0", "--web-dir", dist,
      "--app-data-dir", join(root, "app data")], { cwd: repository, stdio: ["ignore", "pipe", "inherit"] });
    const lines = createInterface({ input: service.stdout! });
    const [line] = await once(lines, "line");
    const { port } = JSON.parse(line);
    await page.addInitScript(() => {
      const host = window as typeof window & { pickerCalls: string[][] };
      host.pickerCalls = [];
      Object.assign(host, { NATIVEAPP_LOCAL_API: "", cimHost: { chooseFile: async ({ properties }: { properties: string[] }) => {
        host.pickerCalls.push(properties);
        throw new Error("The managed bridge only grants folders");
      } } });
    });
    await page.goto(`http://127.0.0.1:${port}`);
    await openVideoFromFolder(page, input);
    const panel = page.getByRole("region", { name: "影片追蹤" });
    const choose = panel.getByRole("button", { name: "選擇影片…" });
    const picked = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/pick-video" && response.ok());
    await choose.click();
    expect(await (await picked).json()).toEqual({ path: input });
    const path = panel.getByLabel("本機影片路徑");
    await expect(path).toHaveValue(/chosen inspection\.avi$/);
    const created = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/videos" && response.status() === 201);
    await panel.getByRole("button", { name: "開啟影片" }).click();
    const original = await (await created).json();
    expect(original.total_frames).toBe(9);
    await expect(panel.getByRole("heading", { name: "chosen inspection.avi" })).toBeVisible();
    expect(await page.evaluate(() => (window as typeof window & { pickerCalls: string[][] }).pickerCalls)).toEqual([]);

    await page.route("**/api/session", async (route) => {
      const response = await route.fetch();
      const data = await response.json();
      await route.fulfill({ response, json: { ...data, capabilities: { ...data.capabilities, pick_video: false } } });
    });
    await page.reload();
    const queue = await openAssetQueue(page);
    await queue.getByRole("button", { name: `開啟 ${basename(input)}`, exact: true }).click();
    await expect(panel.getByRole("heading", { name: "chosen inspection.avi" })).toBeVisible();
    await expect(choose).toHaveCount(0);
    await path.fill(input);
    const reopened = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/videos" && response.status() === 201);
    await panel.getByRole("button", { name: "開啟影片" }).click();
    expect((await (await reopened).json()).session_id).toBe(original.session_id);
  } finally {
    if (service && service.exitCode === null && service.signalCode === null) {
      const exited = once(service, "exit");
      service.kill();
      await exited;
    }
    await rm(root, { recursive: true, force: true });
  }
});

test("imports a standalone Streamlit 008 workspace and opens its saved baseline and tracking results", async ({ page }) => {
  const root = await mkdtemp(join(tmpdir(), "annotation-legacy-video-e2e-"));
  const input = join(root, "legacy inspection.avi");
  const workspace = join(root, "vid_abcdef12_1764590000");
  let service: ReturnType<typeof spawn> | undefined;
  try {
    try {
      await execute(python, [...version, "-c", fixture, input], { timeout: 15_000 });
    } catch (reason) {
      if ((reason as { code?: number }).code === 12) test.skip(true, "OpenCV with MJPEG encoding is optional");
      throw reason;
    }
    const original = await readFile(input);
    await mkdir(join(workspace, "annotations"), { recursive: true });
    const description = { session_id: basename(workspace), video_path: input, fps: 12, width: 80, height: 56,
      anchor_frame_idx: 4, anchor_bboxes: [], time_range_sec: [-0.17, 0.25], labels: ["dent", "scratch"] };
    await writeFile(join(workspace, "session.json"), JSON.stringify(description));
    for (const index of [4, 5]) {
      const shape = { label: index === 4 ? "dent" : "scratch", shape_type: "rectangle", points: [[26, 14], [49, 38]], description: "confidence=0.65" };
      await writeFile(join(workspace, "annotations", `frame_00000${index}.json`), JSON.stringify({ shapes: [shape] }));
    }
    const sidecar = join(workspace, "annotations", "frame_000004.json");
    const sourceAnnotation = await readFile(sidecar);
    service = spawn(python, [...version, "-m", "annotation_web.server", "--port", "0", "--web-dir", dist,
      "--app-data-dir", join(root, "app data")], { cwd: repository, stdio: ["ignore", "pipe", "inherit"] });
    const lines = createInterface({ input: service.stdout! });
    const [line] = await once(lines, "line");
    const { port } = JSON.parse(line);
    const origin = `http://127.0.0.1:${port}`;
    const headers = await annotationHeaders(page, origin);
    const data = { workspace_path: workspace, source_root: root };
    const preview = await page.request.post(`${origin}/api/legacy/videos/preview`, { headers, data });
    await expect(preview).toBeOK();
    const { revision, sessions: [session] } = await preview.json();
    expect(session).toMatchObject({ frame_count: 2, anchor_frame: 4 });
    const applied = await page.request.post(`${origin}/api/legacy/videos/import`, {
      headers, data: { ...data, revision, session_ids: [session.session_id] },
    });
    await expect(applied).toBeOK();
    const { imported: [imported] } = await applied.json();
    await page.goto(origin);
    await openVideoFromFolder(page, input);
    const panel = page.getByRole("region", { name: "影片追蹤" });
    const sessions = panel.getByLabel("影片工作區");
    await expect(sessions).not.toHaveValue(imported.video_id);
    await sessions.selectOption(imported.video_id);
    await expect(panel.getByRole("heading", { name: "legacy inspection.avi" })).toBeVisible();
    await expect(panel.getByRole("button", { name: "第 5 格 人工" })).toBeVisible();
    await expect(panel.getByLabel("第 1 個框選類別")).toHaveValue("dent");
    await expect(panel.getByLabel("向前格數")).toHaveValue("2");
    await panel.getByRole("button", { name: "第 6 格 追蹤" }).click();
    await expect(panel.getByText("平均追蹤信心度 65.0%")).toBeVisible();
    expect(await readFile(input)).toEqual(original);
    expect(await readFile(sidecar)).toEqual(sourceAnnotation);
  } finally {
    if (service && service.exitCode === null && service.signalCode === null) {
      const exited = once(service, "exit");
      service.kill();
      await exited;
    }
    await rm(root, { recursive: true, force: true });
  }
});

test("uses the installed X-AnyLabeling to annotate a baseline frame and track it in React", async ({ page }, testInfo) => {
  const launcher = process.env.ANNOTATION_E2E_XANYLABELING;
  test.skip(!launcher, "Set ANNOTATION_E2E_XANYLABELING to the installed xanylabeling executable");
  test.setTimeout(120_000);
  const root = await mkdtemp(join(tmpdir(), "annotation-native-video-"));
  const input = join(root, "native editor.avi");
  let service: ReturnType<typeof spawn> | undefined;
  try {
    try {
      await execute(python, [...version, "-c", fixture, input, "8"], { timeout: 15_000 });
    } catch (reason) {
      if ((reason as { code?: number }).code === 12) test.skip(true, "OpenCV with MJPEG encoding is optional");
      throw reason;
    }
    const original = await readFile(input);
    const appData = join(root, "app data");
    const driver = join(repository, "web", "e2e", "fixtures", "xanylabeling-qt");
    service = spawn(python, [...version, "-m", "annotation_web.server", "--port", "0", "--web-dir", dist, "--app-data-dir", appData], {
      cwd: repository, stdio: ["ignore", "pipe", "inherit"], env: {
        ...process.env,
        PYTHONPATH: [driver, process.env.PYTHONPATH].filter(Boolean).join(delimiter),
        PYTHONDONTWRITEBYTECODE: "1",
        ANNOTATION_XANY_QT_OUTPUT: root,
        XANYLABELING_EXE: launcher,
      },
    });
    const lines = createInterface({ input: service.stdout! });
    const [line] = await once(lines, "line");
    const { port } = JSON.parse(line);
    lines.close();
    const origin = `http://127.0.0.1:${port}`;
    const headers = await annotationHeaders(page, origin);
    const setup = await page.request.post(`${origin}/api/videos`, {
      headers, data: { video_path: input, labels: ["scratch", "dent"] },
    });
    await expect(setup).toBeOK();
    await page.goto(origin);
    await openVideoFromFolder(page, input);
    const panel = page.getByRole("region", { name: "影片追蹤" });
    await panel.getByLabel("影格編號").fill("5");
    await panel.getByRole("button", { name: "前往" }).click();
    await panel.getByRole("button", { name: "X-AnyLabeling 標注", exact: true }).click();
    await expect(panel.getByText(/第 5 格已在 X-AnyLabeling 開啟/)).toBeVisible({ timeout: 25_000 });

    const report = join(root, "single.json");
    await expect.poll(() => readFile(report, "utf-8").then(() => true, () => false), { timeout: 85_000 }).toBe(true);
    const native = JSON.parse(await readFile(report, "utf-8"));
    expect(native.error).toBeUndefined();
    expect(native.platform).toBeTruthy();
    expect(native.platform).not.toBe("offscreen");
    expect(native.title).toContain("X-AnyLabeling");
    expect(basename(native.image)).toBe("frame_000004.jpg");
    expect(native.image).toContain("xany-anchors");
    expect(native.annotation.shapes[0]).toMatchObject({ shape_type: "rectangle", label: "scratch" });
    await testInfo.attach("X-AnyLabeling video frame", { path: join(root, "single.png"), contentType: "image/png" });

    await expect(panel.getByLabel("第 1 個框選類別")).toHaveValue("scratch");
    await expect(panel.getByRole("button", { name: "第 5 格 人工" })).toBeVisible();
    await panel.getByLabel("向前格數").fill("2");
    await panel.getByLabel("向後格數").fill("2");
    await panel.getByLabel("追蹤完成後以 X-AnyLabeling 開啟整段").check();
    await panel.getByRole("button", { name: "開始追蹤" }).click();
    await expect(panel.getByText(/追蹤完成 · 已處理 4 格/)).toBeVisible();
    await expect(panel.getByRole("button", { name: "第 7 格 追蹤" })).toBeVisible();

    await expect(panel.getByRole("button", { name: "同步片段修正" })).toBeVisible();
    const clipReport = join(root, "video-clip.json");
    await expect.poll(() => readFile(clipReport, "utf-8").then(() => true, () => false), { timeout: 45_000 }).toBe(true);
    const clip = JSON.parse(await readFile(clipReport, "utf-8"));
    expect(clip.error).toBeUndefined();
    expect(clip.platform).toBe(native.platform);
    expect(basename(clip.image)).toBe("frame_000002.jpg");
    expect(clip.files).toHaveLength(5);
    expect(clip.annotation.shapes.map((shape: { label: string }) => shape.label)).toEqual(["scratch", "dent"]);
    await testInfo.attach("X-AnyLabeling video clip", { path: join(root, "video-clip.png"), contentType: "image/png" });
    await panel.getByRole("button", { name: "第 3 格 人工" }).click();
    await expect(panel.getByLabel("第 2 個框選類別")).toHaveValue("dent");
    expect(await readFile(input)).toEqual(original);

    const starterDir = join(root, "pending assets");
    const starterInput = join(starterDir, "unlabeled.avi");
    await mkdir(starterDir);
    await writeFile(starterInput, original);
    await panel.getByLabel("本機影片路徑").fill(starterInput);
    await panel.getByText("設定標籤").click();
    await panel.getByLabel("影片框選標籤").fill("scratch\ndent");
    await panel.getByRole("button", { name: "開啟影片" }).click();
    await expect(panel.getByRole("heading", { name: "unlabeled.avi" })).toBeVisible();
    await page.getByRole("button", { name: "統一標注佇列" }).click();
    const queue = page.getByRole("region", { name: "資產佇列" });
    await queue.getByLabel("資料夾路徑").fill(starterDir);
    await queue.getByRole("button", { name: "掃描資料夾" }).click();
    await queue.getByRole("button", { name: "在 X-AnyLabeling 開啟 unlabeled.avi 的起始片段" }).click();
    const starterReport = join(root, "video-starter.json");
    await expect.poll(() => readFile(starterReport, "utf-8").then(() => true, () => false), { timeout: 45_000 }).toBe(true);
    const starter = JSON.parse(await readFile(starterReport, "utf-8"));
    expect(starter.error).toBeUndefined();
    expect(starter.platform).toBe(native.platform);
    expect(basename(starter.image)).toBe("frame_000000.jpg");
    expect(starter.files).toHaveLength(9);
    expect(starter.annotation.shapes.map((shape: { label: string }) => shape.label)).toEqual(["dent"]);
    const starterRow = queue.getByRole("row").filter({ hasText: "unlabeled.avi" });
    await expect(starterRow.getByText("已標注", { exact: true })).toBeVisible();
    await starterRow.getByRole("button", { name: "開啟 unlabeled.avi", exact: true }).click();
    await expect(panel.getByLabel("第 1 個框選類別")).toHaveValue("dent");
    await testInfo.attach("X-AnyLabeling starter clip", { path: join(root, "video-starter.png"), contentType: "image/png" });
    expect(await readFile(starterInput)).toEqual(original);
  } finally {
    if (service && service.exitCode === null && service.signalCode === null) {
      const exited = once(service, "exit");
      service.kill();
      await exited;
    }
    await rm(root, { recursive: true, force: true });
  }
});
