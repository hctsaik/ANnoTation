import { expect, test, type Locator, type Page } from "@playwright/test";
import { createHash } from "node:crypto";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { chmod, cp, mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const E2E_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(E2E_DIR, "../..");
const WEB_DIST = process.env.ANNOTATION_E2E_WEB_DIST || resolve(REPO_ROOT, "web/dist");
const PNG_FIXTURE = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAEAAAAAwCAIAAAAuKetIAAAAaElEQVR4nNXOQREAIAzAsFL1aEELohCxB9coyNrnUiZxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEufvwNQDBTECXnXy1N4AAAAASUVORK5CYII=",
  "base64",
);

let serviceProcess: ChildProcess | undefined;
let appDataDir = "";
let sourceDir = "";
let exportDir = "";
let servicePort = 0;
let temporaryRoot = "";
let serviceLogs = "";
const temporaryRoots: string[] = [];

async function freeLoopbackPort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolveListen, reject) => {
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", resolveListen);
  });
  const port = (probe.address() as AddressInfo).port;
  await new Promise<void>((resolveClose, reject) => {
    probe.close((error) => error ? reject(error) : resolveClose());
  });
  return port;
}

async function startLocalService(): Promise<ChildProcess> {
  const pythonOverride = process.env.ANNOTATION_PYTHON;
  const executable = pythonOverride ?? (process.platform === "win32" ? "py" : "python3");
  const pythonVersionArgs = !pythonOverride && process.platform === "win32" ? ["-3.14"] : [];
  const child = spawn(executable, [
    ...pythonVersionArgs,
    "-m", "annotation_web.server",
    "--host", "127.0.0.1",
    "--port", String(servicePort),
    "--app-data-dir", appDataDir,
    "--web-dir", WEB_DIST,
  ], { cwd: REPO_ROOT, stdio: ["ignore", "ignore", "pipe"] });
  let logs = "";
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => { logs += chunk; });
  child.once("error", (error) => { logs += `${error.message}\n`; });

  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`Local annotation service exited before becoming ready.\n${logs}`);
    }
    try {
      const response = await fetch(`http://127.0.0.1:${servicePort}/api/health`, { signal: AbortSignal.timeout(500) });
      if (response.ok) {
        serviceLogs += logs;
        return child;
      }
    } catch {
      // The loopback process is still starting.
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
  }
  child.kill();
  serviceLogs += logs;
  throw new Error(`Timed out starting the local annotation service.\n${logs}`);
}

async function stopLocalService(): Promise<void> {
  const child = serviceProcess;
  serviceProcess = undefined;
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  child.kill();
  let timeout: NodeJS.Timeout | undefined;
  await Promise.race([
    once(child, "exit"),
    new Promise((resolveDelay) => { timeout = setTimeout(resolveDelay, 5_000); }),
  ]);
  if (timeout) clearTimeout(timeout);
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
}

test("runs a real local dataset through annotation, review, export, and restart", async ({ page }) => {
  test.setTimeout(60_000);
  temporaryRoot = await mkdtemp(join(tmpdir(), "annotation-local-service-e2e-"));
  temporaryRoots.push(temporaryRoot);
  appDataDir = join(temporaryRoot, "app data");
  sourceDir = join(temporaryRoot, "資料集 with spaces");
  exportDir = join(temporaryRoot, "exports with spaces");
  await mkdir(join(sourceDir, "nested folder"), { recursive: true });
  await writeFile(join(sourceDir, "panel-a.png"), PNG_FIXTURE);
  await writeFile(join(sourceDir, "nested folder", "panel-b.png"), PNG_FIXTURE);
  servicePort = await freeLoopbackPort();
  serviceProcess = await startLocalService();
  const origin = `http://127.0.0.1:${servicePort}`;
  const originalImageHash = createHash("sha256").update(await readFile(join(sourceDir, "panel-a.png"))).digest("hex");

  await page.goto(origin);
  await expect(page.getByRole("navigation", { name: "工作流程" })).toBeVisible();
  await page.getByRole("navigation", { name: "工作流程" }).getByRole("button", { name: /資料集/ }).click();
  await page.getByLabel("資料夾路徑").fill(sourceDir);
  await page.getByRole("button", { name: /開啟資料夾並開始標注/ }).click();

  await expect(page.getByRole("heading", { name: "標注工作台" })).toBeVisible();
  await expect(page.getByRole("button", { name: /panel-a\.png/ })).toBeVisible();
  await expect(page.getByRole("button", { name: /panel-b\.png/ })).toBeVisible();
  const workflow = page.getByRole("navigation", { name: "工作流程" });
  await workflow.getByRole("button", { name: "資料集" }).click();
  await page.getByRole("button", { name: "標籤管理" }).click();
  await page.getByLabel("框選標籤").fill("scratch");
  await page.getByLabel("整張圖片分類").fill("OK\nNG");
  await page.getByLabel("外部標注工具").selectOption("labelme");
  await page.getByRole("button", { name: /保存工作區設定/ }).click();
  await expect(page.getByText("工作區設定已保存")).toBeVisible();
  await workflow.getByRole("button", { name: "標注工作台" }).click();
  await page.getByRole("button", { name: /panel-a\.png/ }).click();
  const canvas = page.getByLabel("圖片與標注框");
  await expect(canvas).toBeVisible();
  const bounds = await canvas.boundingBox();
  expect(bounds).not.toBeNull();
  if (!bounds) throw new Error("Annotation canvas has no visible bounds");
  await page.mouse.move(bounds.x + bounds.width * 0.2, bounds.y + bounds.height * 0.2);
  await page.mouse.down();
  await page.mouse.move(bounds.x + bounds.width * 0.8, bounds.y + bounds.height * 0.8);
  await page.mouse.up();
  await expect(page.getByLabel("第 1 個框選類別")).toBeVisible();
  const sidecarPath = join(sourceDir, "panel-a.json");
  await page.getByRole("button", { name: /保存標注/ }).click();
  await expect(page.getByText("已同步")).toBeVisible();
  await page.getByLabel("分類後開啟下一張").uncheck();
  await page.getByLabel("分類結果").selectOption("OK");
  await expect(page.getByRole("button", { name: /panel-a\.png/ })).toContainText("OK");
  const initialAnnotation = JSON.parse(await readFile(sidecarPath, "utf8")) as { shapes: Array<{ points: number[][] }> };
  const initialPoints = initialAnnotation.shapes[0].points;

  const selectTool = page.getByRole("group", { name: "標注工具" }).getByRole("button", { name: /選取/ });
  await selectTool.click();
  const canvasMetrics = await canvas.evaluate((element: HTMLCanvasElement) => {
    const rect = element.getBoundingClientRect();
    return { width: rect.width, height: rect.height };
  });
  const moveX = canvasMetrics.width * 0.04;
  const moveY = canvasMetrics.height * 0.04;
  await page.mouse.move(bounds.x + bounds.width * 0.5, bounds.y + bounds.height * 0.5);
  await page.mouse.down();
  await page.mouse.move(bounds.x + bounds.width * 0.5 + moveX, bounds.y + bounds.height * 0.5 + moveY);
  await page.mouse.up();
  const beforeResize = await page.locator(".box-coordinates").innerText();

  const resizedBounds = await canvas.boundingBox();
  expect(resizedBounds).not.toBeNull();
  if (!resizedBounds) throw new Error("Annotation canvas has no visible bounds after moving a rectangle");
  await page.mouse.move(resizedBounds.x + resizedBounds.width * 0.84, resizedBounds.y + resizedBounds.height * 0.84);
  await page.mouse.down();
  await page.mouse.move(resizedBounds.x + resizedBounds.width * 0.90, resizedBounds.y + resizedBounds.height * 0.90);
  await page.mouse.up();
  const afterResize = await page.locator(".box-coordinates").innerText();
  expect(afterResize).not.toBe(beforeResize);
  await page.getByRole("button", { name: "復原", exact: true }).click();
  await expect(page.locator(".box-coordinates")).toHaveText(beforeResize);
  await page.getByRole("button", { name: "重做", exact: true }).click();
  await expect(page.locator(".box-coordinates")).toHaveText(afterResize);

  await page.getByRole("button", { name: "刪除第 1 個框選" }).click();
  await expect(page.getByLabel("第 1 個框選類別")).toHaveCount(0);
  await page.getByRole("button", { name: "復原", exact: true }).click();
  await expect(page.getByLabel("第 1 個框選類別")).toBeVisible();
  await page.getByRole("button", { name: "重做", exact: true }).click();
  await expect(page.getByLabel("第 1 個框選類別")).toHaveCount(0);
  await page.getByRole("button", { name: "復原", exact: true }).click();
  await expect(page.getByLabel("第 1 個框選類別")).toBeVisible();

  await page.getByRole("button", { name: /保存標注/ }).click();
  await expect(page.getByText("已同步")).toBeVisible();

  await page.getByRole("button", { name: /panel-b\.png/ }).click();
  await page.getByRole("button", { name: /panel-a\.png/ }).click();
  await expect(page.getByLabel("第 1 個框選類別")).toBeVisible();
  const savedAnnotation = JSON.parse(await readFile(sidecarPath, "utf8")) as { shapes: Array<{ shape_type: string; points: number[][] }> };
  expect(savedAnnotation.shapes).toHaveLength(1);
  expect(savedAnnotation.shapes[0].shape_type).toBe("rectangle");
  expect(savedAnnotation.shapes[0].points).toHaveLength(2);
  expect(savedAnnotation.shapes[0].points[0][0]).toBeGreaterThan(0);
  expect(savedAnnotation.shapes[0].points[0][0]).toBeGreaterThan(initialPoints[0][0]);
  expect(savedAnnotation.shapes[0].points[0][1]).toBeGreaterThan(initialPoints[0][1]);
  expect(savedAnnotation.shapes[0].points[1][0]).toBeGreaterThan(savedAnnotation.shapes[0].points[0][0]);
  expect(savedAnnotation.shapes[0].points[1][1]).toBeGreaterThan(savedAnnotation.shapes[0].points[0][1]);
  expect(savedAnnotation.shapes[0].points[1][0]).toBeGreaterThan(initialPoints[1][0]);
  expect(savedAnnotation.shapes[0].points[1][1]).toBeGreaterThan(initialPoints[1][1]);
  expect(createHash("sha256").update(await readFile(join(sourceDir, "panel-a.png"))).digest("hex")).toBe(originalImageHash);

  await workflow.getByRole("button", { name: "審核" }).click();
  const labelFilter = page.getByLabel("標籤篩選");
  await labelFilter.selectOption("scratch");
  const gallery = page.getByRole("region", { name: "審核圖庫" });
  const galleryImage = gallery.getByRole("button", { name: "詳細檢視 panel-a.png", exact: true });
  await galleryImage.click();
  const quickReview = page.getByRole("dialog", { name: "詳細檢視 · panel-a.png" });
  await expect(quickReview.getByRole("img", { name: "panel-a.png" })).toBeVisible();
  await expect(quickReview.locator("svg rect")).toHaveCount(1);
  await quickReview.getByLabel("顯示標注框").uncheck();
  await expect(quickReview.locator("svg rect")).toHaveCount(0);
  await quickReview.getByLabel("顯示標注框").check();
  await page.setViewportSize({ width: 390, height: 844 });
  const quickBounds = await quickReview.boundingBox();
  expect(quickBounds?.x).toBeGreaterThanOrEqual(0);
  expect(quickBounds!.x + quickBounds!.width).toBeLessThanOrEqual(390);
  await page.setViewportSize({ width: 1440, height: 900 });
  await quickReview.getByLabel("審核備註").fill("邊界確認完成");
  await quickReview.getByRole("button", { name: "核准標注" }).click();
  await expect(quickReview.getByText("已核准這張圖片")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(quickReview).toHaveCount(0);
  await expect(galleryImage).toBeFocused();
  await expect(galleryImage).toHaveAttribute("aria-current", "true");
  await expect(labelFilter).toHaveValue("scratch");
  await page.getByLabel("我已完成必要抽查與異常處理").check();
  const savedReview = JSON.parse(await readFile(join(sourceDir, "panel-a.png.review.json"), "utf8")) as { status: string; comment: string };
  expect(savedReview).toMatchObject({ status: "approved", comment: "邊界確認完成" });

  await workflow.getByRole("button", { name: "匯出" }).click();
  await page.getByLabel("匯出規則").selectOption("qualified");
  await expect(page.getByLabel("允許部分匯出")).toBeVisible();
  for (const format of ["YOLO txt", "Pascal VOC", "ImageFolder", "CSV"]) {
    await page.getByText(format, { exact: true }).click();
  }
  await page.getByLabel("允許部分匯出").check();
  await page.getByText("啟用 Train / Val / Test 分割", { exact: true }).click();
  const splitInputs = page.locator(".split-fields input[type=number]");
  await splitInputs.nth(0).fill("100");
  await splitInputs.nth(1).fill("0");
  await splitInputs.nth(2).fill("0");
  await page.getByLabel("資料夾路徑").fill(exportDir);
  await page.getByRole("button", { name: /檢查並開始匯出/ }).click();
  await expect(page.getByRole("heading", { name: "匯出完成" })).toBeVisible();
  const cocoExport = JSON.parse(await readFile(join(exportDir, "coco_json", "train.json"), "utf8")) as {
    images: Array<{ file_name: string }>;
    annotations: Array<{ bbox: number[] }>;
  };
  expect(cocoExport.images.map((image) => image.file_name)).toEqual(["panel-a.png"]);
  expect(cocoExport.annotations).toHaveLength(1);
  expect(cocoExport.annotations[0].bbox[2]).toBeGreaterThan(0);
  expect(await readFile(join(exportDir, "yolo_txt", "labels", "train", "panel-a.txt"), "utf8")).toMatch(/^0\s/);
  expect(await readdir(join(exportDir, "yolo_txt", "images", "train"))).toEqual(["panel-a.png"]);
  expect(await readFile(join(exportDir, "pascal_voc", "Annotations", "panel-a.xml"), "utf8")).toContain("<name>scratch</name>");
  expect(await readFile(join(exportDir, "pascal_voc", "ImageSets", "Main", "train.txt"), "utf8")).toContain("panel-a");
  expect(await readFile(join(exportDir, "imagefolder", "train", "OK", "panel-a.png"))).toBeTruthy();
  const csvExport = await readFile(join(exportDir, "csv", "annotations.csv"), "utf8");
  expect(csvExport).toContain(",train,OK,scratch,rectangle,");
  expect(csvExport).not.toContain("panel-b.png");

  await workflow.getByRole("button", { name: "標注工作台" }).click();
  await page.getByRole("button", { name: /panel-b\.png/ }).click();
  await page.getByLabel("分類結果").selectOption("OK");
  await expect(page.getByRole("button", { name: /panel-b\.png/ })).toContainText("OK");
  await workflow.getByRole("button", { name: "審核" }).click();
  await page.getByRole("button", { name: "逐張審核" }).click();
  await page.getByRole("button", { name: "確認為負樣本" }).click();
  await expect(page.getByText("已審核為負樣本", { exact: true })).toBeVisible();
  await expect(page.getByLabel("我已完成必要抽查與異常處理")).not.toBeChecked();
  await page.getByLabel("我已完成必要抽查與異常處理").check();
  await workflow.getByRole("button", { name: "匯出" }).click();
  await expect(page.getByLabel("允許部分匯出")).toHaveCount(0);

  const splitExportDir = join(temporaryRoot, "exports train-val split");
  await page.getByLabel("依分類分層").uncheck();
  await splitInputs.nth(0).fill("50");
  await splitInputs.nth(1).fill("50");
  await splitInputs.nth(2).fill("0");
  await page.getByLabel("資料夾路徑").fill(splitExportDir);
  const splitExportResponse = page.waitForResponse((response) =>
    response.request().method() === "POST"
    && new URL(response.url()).pathname.endsWith("/exports"),
  );
  await page.getByRole("button", { name: /檢查並開始匯出/ }).click();
  const splitExportResult = await splitExportResponse;
  expect(splitExportResult.status()).toBe(200);
  expect((await splitExportResult.json()).mode).toBe("done");
  await expect(page.getByRole("heading", { name: "匯出完成" })).toBeVisible();
  const splitCoco = await Promise.all(["train", "val", "test"].map(async (splitName) => ({
    splitName,
    data: JSON.parse(await readFile(join(splitExportDir, "coco_json", `${splitName}.json`), "utf8")) as {
      images: Array<{ file_name: string }>;
    },
  })));
  expect(splitCoco.map(({ splitName, data }) => [splitName, data.images.length])).toEqual([
    ["train", 1], ["val", 1], ["test", 0],
  ]);
  expect(splitCoco.flatMap(({ data }) => data.images.map((image) => image.file_name)).sort())
    .toEqual(["panel-a.png", "panel-b.png"]);

  for (const boundaryCase of [
    { name: "validation-only", ratios: [0, 100, 0], expectedCounts: [0, 2, 0] },
    { name: "test-only", ratios: [0, 0, 100], expectedCounts: [0, 0, 2] },
  ]) {
    const boundaryExportDir = join(temporaryRoot, `exports ${boundaryCase.name}`);
    for (const [index, ratio] of boundaryCase.ratios.entries()) {
      await splitInputs.nth(index).fill(String(ratio));
    }
    await page.getByLabel("資料夾路徑").fill(boundaryExportDir);
    const boundaryExportResponse = page.waitForResponse((response) =>
      response.request().method() === "POST"
      && new URL(response.url()).pathname.endsWith("/exports"),
    );
    await page.getByRole("button", { name: /檢查並開始匯出/ }).click();
    const boundaryExportResult = await boundaryExportResponse;
    expect(boundaryExportResult.status()).toBe(200);
    expect((await boundaryExportResult.json()).mode).toBe("done");
    const boundaryCoco = await Promise.all(["train", "val", "test"].map(async (splitName) => ({
      splitName,
      data: JSON.parse(await readFile(join(boundaryExportDir, "coco_json", `${splitName}.json`), "utf8")) as {
        images: Array<{ file_name: string }>;
      },
    })));
    expect(boundaryCoco.map(({ splitName, data }) => [splitName, data.images.length])).toEqual([
      ["train", boundaryCase.expectedCounts[0]],
      ["val", boundaryCase.expectedCounts[1]],
      ["test", boundaryCase.expectedCounts[2]],
    ]);
    expect(boundaryCoco.flatMap(({ data }) => data.images.map((image) => image.file_name)).sort())
      .toEqual(["panel-a.png", "panel-b.png"]);
  }

  await page.getByLabel("資料夾路徑").fill(join(sourceDir, "panel-a.png", "invalid-destination"));
  await page.getByRole("button", { name: /檢查並開始匯出/ }).click();
  await expect(page.getByRole("heading", { name: "匯出檢查結果" })).toBeVisible();
  await expect(page.getByText(/Export failed/)).toBeVisible();
  const latestHistory = page.locator(".export-aside .export-history-list > ul");
  for (const format of ["coco_json", "yolo_txt", "pascal_voc", "imagefolder", "csv"]) {
    await expect(latestHistory.getByText(format, { exact: true })).toBeVisible();
  }

  await workflow.getByRole("button", { name: "審核" }).click();
  await page.getByRole("button", { name: /panel-b\.png/ }).click();
  await page.getByLabel("審核備註").fill("需補標後重送");
  await expect(page.getByLabel("審核備註")).toHaveValue("需補標後重送");
  await page.getByRole("button", { name: "退回修正" }).click();
  await expect(page.getByText("已退回這張圖片")).toBeVisible();
  const rejectedReview = JSON.parse(await readFile(join(sourceDir, "nested folder", "panel-b.png.review.json"), "utf8")) as { status: string; comment: string };
  expect(rejectedReview).toMatchObject({ status: "rejected", comment: "需補標後重送" });

  await stopLocalService();
  serviceProcess = await startLocalService();
  await page.reload();
  await expect(page.getByRole("heading", { name: "標注工作台" })).toBeVisible();
  await expect(page.getByRole("button", { name: /panel-a\.png/ })).toBeVisible();
  await workflow.getByRole("button", { name: "資料集" }).click();
  await page.getByRole("button", { name: "標籤管理" }).click();
  await expect(page.getByLabel("外部標注工具")).toHaveValue("labelme");
  await workflow.getByRole("button", { name: "標注工作台" }).click();
  await page.getByRole("button", { name: /panel-a\.png/ }).click();
  await expect(page.getByLabel("第 1 個框選類別")).toBeVisible();
  await expect(page.getByLabel("分類結果")).toHaveValue("OK");
  const restoredPanel = page.getByRole("button", { name: /panel-a\.png/ });
  await expect(restoredPanel).toContainText("OK");
  await expect(restoredPanel).toContainText("已核准");
  await expect(page.getByText("已同步")).toBeVisible();
  await workflow.getByRole("button", { name: "審核" }).click();
  await page.getByRole("button", { name: "逐張審核" }).click();
  await expect(page.getByLabel("審核備註")).toHaveValue("邊界確認完成");
  await page.getByLabel("影像篩選").selectOption("rejected");
  await expect(page.getByRole("button", { name: /panel-b\.png/ })).toContainText("已退回");
  await expect(page.getByRole("button", { name: /panel-a\.png/ })).toHaveCount(0);
  await page.getByRole("button", { name: /panel-b\.png/ }).click();
  await expect(page.getByLabel("審核備註")).toHaveValue("需補標後重送");
  await page.getByRole("button", { name: "清除", exact: true }).click();
  await workflow.getByRole("button", { name: "匯出" }).click();
  const recentExports = latestHistory.locator(".history-row");
  await expect(recentExports).toHaveCount(5);
  await expect(page.locator(".export-aside").getByText(/較早的匯出記錄/)).toBeVisible();
  expect(new Set(await recentExports.locator("strong").allTextContents())).toEqual(
    new Set(["coco_json", "yolo_txt", "pascal_voc", "imagefolder", "csv"]),
  );
  expect(createHash("sha256").update(await readFile(join(sourceDir, "panel-a.png"))).digest("hex")).toBe(originalImageHash);

  await workflow.getByRole("button", { name: "標注工作台" }).click();
  await page.getByRole("button", { name: /panel-a\.png/ }).click();
  const clearClassificationResponse = page.waitForResponse((response) =>
    response.request().method() === "PUT"
    && new URL(response.url()).pathname.endsWith("/classification"),
  );
  await page.getByLabel("分類結果").selectOption("");
  expect((await clearClassificationResponse).status()).toBe(200);
  await expect(page.getByLabel("分類結果")).toHaveValue("");
  await expect(page.getByRole("button", { name: /panel-a\.png/ })).not.toContainText("OK");
  await page.getByRole("button", { name: /panel-b\.png/ }).click();
  await page.getByRole("button", { name: /panel-a\.png/ }).click();
  await expect(page.getByLabel("分類結果")).toHaveValue("");

  await stopLocalService();
  serviceProcess = await startLocalService();
  await page.reload();
  await expect(page.getByRole("heading", { name: "標注工作台" })).toBeVisible();
  await page.getByRole("button", { name: /panel-a\.png/ }).click();
  await expect(page.getByLabel("分類結果")).toHaveValue("");
  await expect(page.getByRole("button", { name: /panel-a\.png/ })).not.toContainText("OK");
});

test("imports a local YOLO model through React into app data without exposing its source path", async ({ page }) => {
  test.setTimeout(60_000);
  await stopLocalService();
  temporaryRoot = await mkdtemp(join(tmpdir(), "annotation-local-model-e2e-"));
  temporaryRoots.push(temporaryRoot);
  appDataDir = join(temporaryRoot, "app data");
  sourceDir = join(temporaryRoot, "model dataset");
  await mkdir(sourceDir, { recursive: true });
  await writeFile(join(sourceDir, "panel-a.png"), PNG_FIXTURE);
  servicePort = await freeLoopbackPort();
  serviceProcess = await startLocalService();

  await page.goto(`http://127.0.0.1:${servicePort}`);
  await page.getByRole("navigation", { name: "工作流程" }).getByRole("button", { name: "資料集" }).click();
  await page.getByLabel("資料夾路徑").fill(sourceDir);
  await page.getByRole("button", { name: /開啟資料夾並開始標注/ }).click();
  await expect(page.getByRole("heading", { name: "標注工作台" })).toBeVisible();

  const modelBytes = Buffer.from("small local YOLO model fixture");
  const modelHash = createHash("sha256").update(modelBytes).digest("hex");
  await page.getByRole("tab", { name: "AI 預標注" }).click();
  await expect(page.getByRole("button", { name: "匯入本機模型檔…" })).toBeEnabled();
  await page.getByLabel("匯入本機 YOLO 模型").setInputFiles({
    name: "inspection-yolo.pt",
    mimeType: "application/octet-stream",
    buffer: modelBytes,
  });
  const modelField = page.getByRole("textbox", { name: "模型檔案路徑" });
  await expect(modelField).toHaveValue("inspection-yolo.pt");
  expect(await modelField.inputValue()).not.toContain(temporaryRoot);
  await expect(page.getByText(/本機模型 inspection-yolo\.pt 已保存至 ANnoTation App data/)).toBeVisible();
  expect(await readFile(join(appDataDir, "models", "yolo", `${modelHash}.pt`))).toEqual(modelBytes);
});

test("recovers from empty imports and supports keyboard editing at desktop and narrow widths", async ({ page }) => {
  test.setTimeout(60_000);
  temporaryRoot = await mkdtemp(join(tmpdir(), "annotation-a11y-e2e-"));
  temporaryRoots.push(temporaryRoot);
  appDataDir = join(temporaryRoot, "app data");
  sourceDir = join(temporaryRoot, "empty input");
  await mkdir(sourceDir, { recursive: true });
  servicePort = await freeLoopbackPort();
  serviceProcess = await startLocalService();
  await page.goto(`http://127.0.0.1:${servicePort}`);
  const errors: Error[] = [];
  page.on("pageerror", (error) => errors.push(error));
  const navigation = page.getByRole("navigation", { name: "工作流程" });
  await navigation.getByRole("button", { name: "資料集" }).click();
  const selectedStage = navigation.getByRole("button", { name: "資料集" });
  const sourcePath = page.getByLabel("資料夾路徑");
  await sourcePath.fill(sourceDir);
  const create = page.getByRole("button", { name: /開啟資料夾並開始標注/ });
  await create.click();
  await expect(page.getByRole("alert")).toContainText("資料夾沒有支援的影像");
  await expect(selectedStage).toHaveAttribute("aria-current", "page");
  await expect(page.getByRole("heading", { name: "試著標注第一張圖" })).toBeVisible();
  await expect(page.locator(".manifest-row")).toHaveCount(0);
  await expect(page.getByLabel("目前資料集", { exact: true })).toHaveCount(0);
  await expect(sourcePath).toHaveValue(sourceDir);
  await writeFile(join(sourceDir, "inspection.png"), PNG_FIXTURE);
  await create.click();
  await expect(page.getByRole("heading", { name: "標注工作台" })).toBeVisible();
  await expect(navigation.getByRole("button", { name: "標注工作台" })).toHaveAttribute("aria-current", "page");
  const canvas = page.getByLabel("圖片與標注框");
  const centered = page.getByRole("button", { name: "新增置中框" });
  const initialCanvasWidth = (await page.locator(".canvas-frame").boundingBox())!.width;
  const focusMode = page.getByRole("button", { name: "專注畫布" });
  await focusMode.click();
  await expect(page.getByRole("button", { name: "還原工作台" })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("heading", { name: "影像清單" })).toBeHidden();
  await expect.poll(async () => (await page.locator(".canvas-frame").boundingBox())?.width ?? 0).toBeGreaterThan(initialCanvasWidth + 250);
  await expect(centered).toBeEnabled();
  await centered.focus();
  await page.keyboard.press("Enter");
  await expect(canvas).toBeFocused();
  await expect(page.getByLabel("第 1 個框選類別")).toBeVisible();
  await page.keyboard.press("ArrowRight");
  const tools = page.getByRole("group", { name: "標注工具" });
  await page.keyboard.press("v");
  await expect(tools.getByRole("button", { name: "選取" })).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("b");
  await expect(tools.getByRole("button", { name: "框選" })).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("/");
  await expect(page.getByRole("combobox", { name: "搜尋框選類別" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(canvas).toBeFocused();
  await page.keyboard.press("Control+s");
  await expect(page.getByText("已同步", { exact: true })).toBeVisible();
  const shape = JSON.parse(await readFile(join(sourceDir, "inspection.json"), "utf8")).shapes[0];
  expect(shape.points[0][0]).toBe(25);
  await page.getByRole("button", { name: "還原工作台" }).click();
  await expect(focusMode).toHaveAttribute("aria-pressed", "false");
  await expect(page.getByRole("heading", { name: "影像清單" })).toBeVisible();
  await focusMode.click();
  await page.keyboard.press("Control+k");
  await expect(page.getByLabel(/搜尋影像名稱/)).toBeFocused();
  await expect(focusMode).toHaveAttribute("aria-pressed", "false");

  function contrast(first: string, second: string) {
    const luminance = (color: string) => {
      const channels = (color.match(/\d+/g) ?? []).slice(0, 3).map((channel) => Number(channel) / 255);
      const [r, g, b] = channels.map((value) => value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4);
      return .2126 * r + .7152 * g + .0722 * b;
    };
    const ratios = [luminance(first), luminance(second)].sort((a, b) => b - a);
    return (ratios[0] + .05) / (ratios[1] + .05);
  }
  for (const width of [1440, 1180, 820, 390, 320]) {
    await page.setViewportSize({ width, height: 900 });
    const metrics = await page.locator(".canvas-hint").evaluate((element) => ({
      client: document.documentElement.clientWidth,
      scroll: document.documentElement.scrollWidth,
      textSize: Number.parseFloat(getComputedStyle(element).fontSize),
      textColor: getComputedStyle(element).color,
      panelColor: getComputedStyle(element.closest(".canvas-panel")!).backgroundColor,
      channelsAtSameHeight: Math.abs(document.querySelector(".item-sidebar")!.getBoundingClientRect().top - document.querySelector(".inspector-column")!.getBoundingClientRect().top) < 2,
    }));
    expect(metrics.scroll, `horizontal overflow at ${width}px`).toBe(metrics.client);
    expect(metrics.textSize).toBeGreaterThanOrEqual(12);
    expect(contrast(metrics.textColor, metrics.panelColor)).toBeGreaterThanOrEqual(4.5);
    if (width >= 1180) expect(metrics.channelsAtSameHeight).toBe(true);
    if (width === 390) {
      await page.evaluate(() => window.scrollTo(0, 0));
      const toolbar = page.locator(".canvas-toolbar");
      expect((await toolbar.boundingBox())?.height).toBeLessThan(110);
      await expect(page.getByRole("button", { name: "下一張影像" })).toBeInViewport();
      await expect(page.getByRole("button", { name: "保存標注" })).toBeInViewport();
      const options = page.locator(".canvas-view-menu");
      await options.getByText("輔助", { exact: true }).click();
      await expect(options.getByRole("button", { name: "十字輔助線" })).toBeVisible();
      await options.getByText("輔助", { exact: true }).click();
    }
    await page.getByRole("tab", { name: "AI 預標注" }).click();
    await expect(page.getByRole("region", { name: "AI 預標注" }).getByLabel("模型來源")).toBeVisible();
    await page.getByRole("tab", { name: "物件" }).click();
  }
  expect(errors).toEqual([]);
});

test("onboards a model from the demo, browser script picker, and recent settings", async ({ page }) => {
  temporaryRoot = await mkdtemp(join(tmpdir(), "annotation-model-onboarding-e2e-"));
  temporaryRoots.push(temporaryRoot);
  appDataDir = join(temporaryRoot, "app data");
  sourceDir = join(temporaryRoot, "input images");
  await mkdir(sourceDir, { recursive: true });
  await writeFile(join(sourceDir, "sample.png"), PNG_FIXTURE);
  await writeFile(join(sourceDir, "target.png"), PNG_FIXTURE);
  servicePort = await freeLoopbackPort();
  serviceProcess = await startLocalService();
  await page.goto(`http://127.0.0.1:${servicePort}`);
  await page.getByRole("navigation", { name: "工作流程" }).getByRole("button", { name: "資料集" }).click();
  await page.getByLabel("資料夾路徑").fill(sourceDir);
  await page.getByRole("button", { name: /開啟資料夾並開始標注/ }).click();

  await page.getByRole("tab", { name: "AI 預標注" }).click();
  const panel = page.getByRole("region", { name: "AI 預標注" });
  await panel.getByRole("button", { name: "試看一張範例" }).click();
  await expect(panel.getByRole("heading", { name: "預標注操作範例" })).toBeFocused();
  await expect(page.locator(".canvas-suggestions")).toHaveText("操作範例：紫色虛線為示範框，不會寫入標注。");
  await expect(panel.getByRole("button", { name: /套用到/ })).toHaveCount(0);
  expect((await readdir(sourceDir)).sort()).toEqual(["sample.png", "target.png"]);
  await panel.getByRole("button", { name: "設定自己的模型" }).click();
  await expect(panel.getByLabel("模型來源")).toBeFocused();
  await panel.getByLabel("模型來源").selectOption("python");
  const download = page.waitForEvent("download");
  await panel.getByRole("link", { name: "下載 Python 範例" }).click();
  const downloaded = await download;
  expect(downloaded.suggestedFilename()).toBe("annotation_adapter.py");
  const adapter = join(temporaryRoot, downloaded.suggestedFilename());
  await downloaded.saveAs(adapter);
  const chooser = page.waitForEvent("filechooser");
  await panel.getByRole("button", { name: "匯入 Python 檔案…" }).click();
  await (await chooser).setFiles(adapter);
  await expect(panel.getByLabel("Python 腳本路徑")).toHaveValue("annotation_adapter.py");
  await panel.getByText("Python 環境 · 自動選擇").click();
  await panel.getByLabel("Python 執行檔路徑（選填）").fill(join(temporaryRoot, "missing", "python"));
  const check = panel.getByRole("button", { name: "檢查模型設定" });
  await check.click();
  await expect(panel.getByRole("alert")).toContainText("請指定有效的 Python 執行檔");
  await panel.getByRole("button", { name: "使用自動選擇" }).click();
  await check.click();
  await expect(panel.getByRole("status")).toContainText("已找到腳本與 Python");
  const trust = panel.getByLabel("我信任這個本機腳本並允許執行");
  const trial = panel.getByRole("button", { name: "試跑並預覽此圖" });
  await expect(trial).toBeDisabled();
  await trust.check();
  await page.getByTitle("AI 預標注 target.png", { exact: true }).click();
  await expect(panel.getByRole("heading", { name: "推論預覽" })).toBeFocused();
  await expect(page.getByLabel("影像清單", { exact: true }).getByRole("button", { name: /target\.png/ })).toHaveAttribute("aria-current", "true");
  await expect(panel.getByRole("list", { name: "預覽影像" })).toContainText("target.png");
  await panel.getByRole("button", { name: "全部採納", exact:true }).click();
  await expect(panel.getByRole("button", { name: "套用到 1 張影像" })).toBeEnabled();
  expect((await readdir(sourceDir)).sort()).toEqual(["sample.png", "target.png"]);

  await page.reload();
  await expect(page.locator(".image-header")).toContainText("target.png");
  await page.getByLabel("影像清單", {exact:true}).getByRole("button", {name:/sample\.png/}).click();
  await expect(page.locator(".image-header")).toContainText("sample.png");
  await page.getByRole("tab", { name: "AI 預標注" }).click();
  await panel.getByLabel("最近使用的模型").selectOption({ label: "annotation_adapter.py · Python" });
  await expect(panel.getByLabel("Python 腳本路徑")).toHaveValue("annotation_adapter.py");
  await expect(trust).not.toBeChecked();
  await expect(trial).toBeDisabled();
  await trust.check();
  await trial.click();
  await panel.getByRole("button", { name: "全部採納", exact:true }).click();
  await panel.getByRole("button", { name: "套用到 1 張影像" }).click();
  await expect(panel.getByText(/已套用 1 張/)).toBeVisible();
  expect(JSON.parse(await readFile(join(sourceDir, "sample.json"), "utf8")).shapes[0]).toMatchObject({
    label: "object", annotation_source: { provider: "python", model_name: "annotation_adapter.py" },
  });
  expect(await readFile(join(sourceDir, "sample.png"))).toEqual(PNG_FIXTURE);

  const originalScript = join(temporaryRoot, "model adapter.py");
  await writeFile(join(temporaryRoot, "fixture_labels.py"), 'LABEL = "part"\n');
  await writeFile(originalScript, [
    "import json", "from fixture_labels import LABEL",
    'print(json.dumps({"predictions": [{"label": LABEL, "score": 0.98, "points": [[4, 4], [35, 27]]}]}))',
  ].join("\n"));
  await page.addInitScript(() => {
    Object.defineProperty(window, "NATIVEAPP_LOCAL_API", { value: "" });
    Object.defineProperty(window, "cimHost", { value: {
      chooseFile: async () => { throw new Error("This NativeApp bridge only selects folders"); },
    } });
  });
  const fileRequests: string[] = [];
  await page.route("**/api/pick-file", async (route) => {
    expect(route.request().headers()["x-annotation-token"]).toBeTruthy();
    fileRequests.push(route.request().postDataJSON().purpose);
    await route.fulfill({ json: { path: originalScript } });
  });
  await page.reload();
  await page.getByLabel("影像清單", { exact: true }).getByRole("button", { name: /target\.png/ }).click();
  await page.getByRole("tab", { name: "AI 預標注" }).click();
  await panel.getByLabel("模型來源").selectOption("python");
  await panel.getByRole("button", { name: "使用原始位置…" }).click();
  await expect(panel.getByLabel("Python 腳本路徑")).toHaveValue(originalScript);
  expect(fileRequests).toEqual(["script"]);
  await trust.check();
  await trial.click();
  await panel.getByRole("button", { name: "全部採納", exact:true }).click();
  await panel.getByRole("button", { name: "套用到 1 張影像" }).click();
  await expect(panel.getByText(/已套用 1 張/)).toBeVisible();
  expect(JSON.parse(await readFile(join(sourceDir, "target.json"), "utf8")).shapes[0].label).toBe("part");
});

test("previews and applies a custom Python batch without touching human labels", async ({ page }) => {
  test.setTimeout(60_000);
  temporaryRoot = await mkdtemp(join(tmpdir(), "annotation-custom-python-e2e-"));
  temporaryRoots.push(temporaryRoot);
  appDataDir = join(temporaryRoot, "app data");
  sourceDir = join(temporaryRoot, "input images");
  await mkdir(sourceDir, { recursive: true });
  for (const name of ["a.png", "b.png", "c.png"]) await writeFile(join(sourceDir, name), PNG_FIXTURE);
  const existing = JSON.stringify({ imagePath: "a.png", imageWidth: 64, imageHeight: 48, shapes: [
    { label: "scratch", shape_type: "rectangle", points: [[2, 4], [10, 15]], description: "human" },
  ] });
  await writeFile(join(sourceDir, "a.json"), existing);
  const scriptPath = join(temporaryRoot, "my detector.py");
  await writeFile(scriptPath, [
    "import argparse, json", "from pathlib import Path", "parser = argparse.ArgumentParser()",
    "parser.add_argument('--image', required=True)", "image = Path(parser.parse_args().image)",
    "if image.name == 'c.png' and not Path(__file__).with_suffix('.ready').exists():",
    "    raise SystemExit(7)",
    "print(json.dumps({'predictions':[{'label':'defect', 'score':0.9, 'points':[[16, 12], [50, 40]]}]}))",
  ].join("\n"));
  servicePort = await freeLoopbackPort();
  serviceProcess = await startLocalService();
  await page.goto(`http://127.0.0.1:${servicePort}`);
  const workflow = page.getByRole("navigation", { name: "工作流程" });
  await workflow.getByRole("button", { name: "資料集" }).click();
  await page.getByLabel("資料夾路徑").fill(sourceDir);
  await page.getByRole("button", { name: /開啟資料夾並開始標注/ }).click();
  await expect(page.getByRole("button", { name: /b\.png/ })).toBeVisible();
  await workflow.getByRole("button", { name: "資料集" }).click();
  await page.getByRole("button", { name: "標籤管理" }).click();
  await page.getByLabel("框選標籤").fill("scratch\ndent");
  await page.getByRole("button", { name: /保存工作區設定/ }).click();
  await expect(page.getByText("工作區設定已保存")).toBeVisible();
  await workflow.getByRole("button", { name: "標注工作台" }).click();

  await page.getByRole("tab", { name: "AI 預標注" }).click();
  const panel = page.getByRole("region", { name: "AI 預標注" });
  await panel.getByLabel("模型來源").selectOption("python");
  await panel.getByLabel("Python 腳本路徑").fill(scriptPath);
  await panel.getByLabel("推論範圍").selectOption("filtered");
  await expect(panel.getByRole("button", { name: "預覽這批 3 張" })).toBeDisabled();
  await panel.getByLabel("我信任這個本機腳本並允許執行").check();
  await panel.getByRole("button", { name: "預覽這批 3 張" }).click();
  await expect(panel.getByRole("heading", { name: "推論預覽" })).toBeFocused();
  await expect(panel.getByRole("button", { name: "調整推論設定" })).toHaveAttribute("aria-expanded", "false");
  await expect(panel.getByText("已略過", { exact: true })).toBeVisible();
  await expect(panel.getByText("失敗", { exact: true })).toBeVisible();
  expect(await readdir(sourceDir)).toEqual(expect.not.arrayContaining(["b.json"]));
  await expect(panel.getByRole("button", { name: "套用到 0 張影像" })).toBeDisabled();
  await panel.getByLabel(/defect → 專案標籤/).selectOption("label:dent");
  await panel.getByRole("button", { name: "b.png" }).click();
  await expect(page.getByText(/模型預覽：1 個建議/)).toBeVisible();
  await page.getByRole("tab", { name: "物件" }).click();
  await expect(page.getByLabel("第 1 個框選類別")).toHaveCount(0);
  await page.getByRole("tab", { name: "AI 預標注" }).click();
  await panel.getByRole("button", { name: "全部採納", exact:true }).click();
  await panel.getByRole("button", { name: "套用到 1 張影像" }).click();
  await expect(panel.getByText(/已套用 1 張/)).toBeVisible();
  await page.getByRole("tab", { name: "物件" }).click();
  await expect(page.getByLabel("第 1 個框選類別")).toHaveValue("dent");
  expect(await readFile(join(sourceDir, "a.json"), "utf8")).toBe(existing);
  const saved = JSON.parse(await readFile(join(sourceDir, "b.json"), "utf8"));
  expect(saved.shapes[0]).toMatchObject({ label: "dent", score: 0.9, annotation_source: { provider: "python", predicted_label: "defect" } });
  expect(await readFile(join(sourceDir, "b.png"))).toEqual(PNG_FIXTURE);
  await writeFile(join(temporaryRoot, "my detector.ready"), "");
  await page.getByRole("tab", { name: "AI 預標注" }).click();
  await panel.getByRole("button", { name: "重試 c.png" }).click();
  await panel.getByRole("button", { name: "全部採納", exact:true }).click();
  await expect(panel.getByRole("button", { name: "套用到 1 張影像" })).toBeEnabled();
  await panel.getByRole("button", { name: "套用到 1 張影像" }).click();
  await expect(panel.getByText(/已套用 1 張/)).toBeVisible();
  expect(JSON.parse(await readFile(join(sourceDir, "c.json"), "utf8")).shapes[0].label).toBe("dent");
});

test("confirms and applies a whole-dataset Python run in bounded batches", async ({ page }) => {
  test.setTimeout(65_000);
  temporaryRoot = await mkdtemp(join(tmpdir(), "annotation-whole-dataset-ai-e2e-"));
  temporaryRoots.push(temporaryRoot);
  appDataDir = join(temporaryRoot, "app data");
  sourceDir = join(temporaryRoot, "input images");
  await mkdir(sourceDir, { recursive: true });
  for (let index = 0; index < 103; index += 1) {
    await writeFile(join(sourceDir, `panel-${String(index).padStart(3, "0")}.png`), PNG_FIXTURE);
  }
  const existing = JSON.stringify({ imagePath: "panel-000.png", shapes: [
    { label: "scratch", shape_type: "rectangle", points: [[2, 4], [10, 15]], description: "human" },
  ] });
  const approved = JSON.stringify({ status: "approved", comment: "leave reviewed image unchanged" });
  await writeFile(join(sourceDir, "panel-000.json"), existing);
  await writeFile(join(sourceDir, "panel-101.png.review.json"), approved);
  const detector = join(temporaryRoot, "dataset detector.py");
  await writeFile(detector, [
    "import argparse, json", "from pathlib import Path", "parser = argparse.ArgumentParser()",
    "parser.add_argument('--image', required=True)", "image = Path(parser.parse_args().image)",
    "label = 'unexpected' if image.name == 'panel-100.png' else 'scratch'",
    "print(json.dumps({'predictions':[{'label':label, 'score':0.9, 'points':[[16, 12], [50, 40]]}]}))",
  ].join("\n"));
  servicePort = await freeLoopbackPort();
  serviceProcess = await startLocalService();
  await page.goto(`http://127.0.0.1:${servicePort}`);
  const workflow = page.getByRole("navigation", { name: "工作流程" });
  await workflow.getByRole("button", { name: "資料集" }).click();
  await page.getByLabel("資料夾路徑").fill(sourceDir);
  await page.getByRole("button", { name: /開啟資料夾並開始標注/ }).click();
  await expect(page.getByRole("heading", { name: "標注工作台" })).toBeVisible();
  await workflow.getByRole("button", { name: "資料集" }).click();
  await page.getByRole("button", { name: "標籤管理" }).click();
  await page.getByLabel("框選標籤").fill("scratch");
  await page.getByRole("button", { name: /保存工作區設定/ }).click();
  await expect(page.getByText("工作區設定已保存")).toBeVisible();
  await workflow.getByRole("button", { name: "標注工作台" }).click();
  const search = page.getByLabel("搜尋影像名稱或資料夾");
  await search.fill("panel-102");

  const previewSizes: number[] = [];
  const applySizes: number[] = [];
  page.on("request", (request) => {
    if (request.method() !== "POST") return;
    if (request.url().endsWith("/prelabel/preview")) previewSizes.push(request.postDataJSON().item_ids.length);
    if (request.url().endsWith("/prelabel/apply")) applySizes.push(request.postDataJSON().item_ids.length);
  });
  await page.getByRole("tab", { name: "AI 預標注" }).click();
  const panel = page.getByRole("region", { name: "AI 預標注" });
  await panel.getByLabel("模型來源").selectOption("python");
  await panel.getByLabel("Python 腳本路徑").fill(detector);
  const run = panel.getByRole("button", { name: "對整個資料集預標注（103 張）" });
  await expect(run).toBeDisabled();
  await panel.getByLabel("我信任這個本機腳本並允許執行").check();
  const confirmation = page.waitForEvent("dialog");
  const click = run.click();
  const dialog = await confirmation;
  expect(dialog.message()).toContain("103 張影像");
  expect(previewSizes).toEqual([]);
  await dialog.accept();
  await click;

  await expect(panel.getByText(/已處理全資料集.*103 \/ 103.*已套用 100 張.*略過 2 張.*未對應 1 張.*失敗 0 張/)).toBeVisible({ timeout: 45_000 });
  await expect(panel.getByText("panel-100.png · 未對應 unexpected")).toBeVisible();
  await expect(search).toHaveValue("panel-102");
  expect(previewSizes).toEqual([100, 3]);
  expect(applySizes.reduce((total, size) => total + size, 0)).toBe(100);
  expect(await readFile(join(sourceDir, "panel-000.json"), "utf8")).toBe(existing);
  expect(await readFile(join(sourceDir, "panel-101.png.review.json"), "utf8")).toBe(approved);
  expect(await readFile(join(sourceDir, "panel-102.png"))).toEqual(PNG_FIXTURE);
  for (const name of ["panel-002", "panel-102"]) {
    expect(JSON.parse(await readFile(join(sourceDir, `${name}.json`), "utf8")).shapes[0]).toMatchObject({
      label: "scratch", annotation_source: { provider: "python", model_name: "dataset detector.py" },
    });
  }
  for (const name of ["panel-100", "panel-101"]) {
    await expect(readFile(join(sourceDir, `${name}.json`))).rejects.toMatchObject({ code: "ENOENT" });
  }
});

test("applies a Python whole-image classifier while preserving geometry and human classifications", async ({ page }) => {
  test.setTimeout(60_000);
  temporaryRoot = await mkdtemp(join(tmpdir(), "annotation-python-classifier-e2e-"));
  temporaryRoots.push(temporaryRoot);
  appDataDir = join(temporaryRoot, "app data");
  sourceDir = join(temporaryRoot, "input images");
  await mkdir(sourceDir, { recursive: true });
  for (const name of ["a.png", "b.png"]) await writeFile(join(sourceDir, name), PNG_FIXTURE);
  const sidecar = JSON.stringify({ imagePath: "a.png", flags: { human: true }, shapes: [
    { label: "scratch", shape_type: "rectangle", points: [[2, 4], [10, 15]] },
  ] });
  await writeFile(join(sourceDir, "a.json"), sidecar);
  const scriptPath = join(temporaryRoot, "classifier.py");
  await writeFile(scriptPath, `print('{"classification":{"label":"defective","score":0.93}}')\n`);
  servicePort = await freeLoopbackPort();
  serviceProcess = await startLocalService();
  await page.goto(`http://127.0.0.1:${servicePort}`);
  const workflow = page.getByRole("navigation", { name: "工作流程" });
  await workflow.getByRole("button", { name: "資料集" }).click();
  await page.getByLabel("資料夾路徑").fill(sourceDir);
  await page.getByRole("button", { name: /開啟資料夾並開始標注/ }).click();
  await expect(page.getByRole("button", { name: /b\.png/ })).toBeVisible();
  await workflow.getByRole("button", { name: "資料集" }).click();
  await page.getByRole("button", { name: "標籤管理" }).click();
  await page.getByLabel("框選標籤").fill("scratch");
  await page.getByLabel("整張圖片分類").fill("OK\nNG");
  await page.getByRole("button", { name: /保存工作區設定/ }).click();
  await expect(page.getByText("工作區設定已保存")).toBeVisible();
  await workflow.getByRole("button", { name: "標注工作台" }).click();
  const itemList = page.getByLabel("影像清單", { exact: true });
  await itemList.getByRole("button", { name: /b\.png/ }).click();
  await page.getByLabel("分類結果").selectOption("OK");
  await expect(itemList.getByRole("button", { name: /b\.png/ })).toContainText("OK");
  await itemList.getByRole("button", { name: /a\.png/ }).click();
  await expect(page.getByLabel("分類結果")).toHaveValue("");

  await page.getByRole("tab", { name: "AI 預標注" }).click();
  const panel = page.getByRole("region", { name: "AI 預標注" });
  await panel.getByLabel("模型來源").selectOption("python");
  await panel.getByLabel("推論類型").selectOption("classification");
  await panel.getByLabel("Python 腳本路徑").fill(scriptPath);
  await panel.getByLabel("推論範圍").selectOption("filtered");
  await panel.getByLabel("我信任這個本機腳本並允許執行").check();
  await panel.getByRole("button", { name: "預覽這批 2 張" }).click();
  await expect(panel.getByText("defective · 93%")).toBeVisible();
  await expect(panel.getByText("保留既有影像分類。")).toBeVisible();
  await page.getByRole("tab", { name: "物件" }).click();
  await expect(page.getByLabel("分類結果")).toHaveValue("");
  expect(await readFile(join(sourceDir, "a.json"), "utf8")).toBe(sidecar);
  await page.getByRole("tab", { name: "AI 預標注" }).click();
  await panel.getByLabel(/defective → 整張影像分類/).selectOption("label:NG");
  await panel.getByRole("button", { name: "全部採納", exact:true }).click();
  await panel.getByRole("button", { name: "套用到 1 張影像" }).click();
  await expect(panel.getByText(/已套用 1 張（1 個分類）/)).toBeVisible();
  await page.getByRole("tab", { name: "物件" }).click();
  await expect(page.getByLabel("分類結果")).toHaveValue("NG");
  await expect(page.getByLabel("第 1 個框選類別")).toHaveValue("scratch");
  await page.reload();
  await expect(itemList.getByRole("button", { name: /a\.png/ })).toContainText("NG");
  await expect(itemList.getByRole("button", { name: /b\.png/ })).toContainText("OK");
  expect(JSON.parse(await readFile(join(sourceDir, "a.json"), "utf8"))).toEqual({
    ...JSON.parse(sidecar), flags: { human: true, classification: "NG", confidence: 0.93 },
  });
});

test("imports a TorchScript classifier, applies its result, and reopens the saved classification", async ({ page }) => {
  test.skip(process.env.ANNOTATION_E2E_TORCHSCRIPT !== "1", "Set ANNOTATION_E2E_TORCHSCRIPT=1 with PyTorch and torchvision installed");
  test.setTimeout(60_000);
  temporaryRoot = await mkdtemp(join(tmpdir(), "annotation-torchscript-e2e-"));
  temporaryRoots.push(temporaryRoot);
  appDataDir = join(temporaryRoot, "app data");
  sourceDir = join(temporaryRoot, "input images");
  await mkdir(sourceDir, { recursive: true });
  const image = join(sourceDir, "panel.png");
  const sidecar = join(sourceDir, "panel.json");
  const imageBytes = await readFile(join(E2E_DIR, "fixtures/image-format-matrix/root-2.png"));
  const original = { imagePath: "panel.png", flags: { human: true }, shapes: [
    { label: "scratch", shape_type: "rectangle", points: [[2, 3], [10, 9]] },
  ] };
  await writeFile(image, imageBytes);
  await writeFile(sidecar, JSON.stringify(original));
  const checkpoint = join(temporaryRoot, "fixture classifier.pth");
  const python = process.env.ANNOTATION_PYTHON ?? (process.platform === "win32" ? "py" : "python3");
  const pythonArgs = !process.env.ANNOTATION_PYTHON && process.platform === "win32" ? ["-3.14"] : [];
  execFileSync(python, [...pythonArgs, "-c", `
import sys
import torch

class Classifier(torch.nn.Module):
    def forward(self, images):
        score = images.mean(dim=(1, 2, 3)) * 0 + 4
        return torch.stack((-score, score), dim=1)

example = torch.zeros(1, 3, 224, 224)
torch.jit.trace(Classifier().eval(), example).save(sys.argv[1], _extra_files={"class_names.json": '["OK", "NG"]'})
`, checkpoint], { timeout: 20_000 });

  servicePort = await freeLoopbackPort();
  serviceProcess = await startLocalService();
  await page.goto(`http://127.0.0.1:${servicePort}`);
  await page.getByRole("navigation", { name: "工作流程" }).getByRole("button", { name: "資料集" }).click();
  await page.getByLabel("資料夾路徑").fill(sourceDir);
  await page.getByRole("button", { name: /開啟資料夾並開始標注/ }).click();
  await expect(page.getByLabel("分類結果")).toHaveValue("");
  await page.getByRole("tab", { name: "AI 預標注" }).click();
  const panel = page.getByRole("region", { name: "AI 預標注" });
  await panel.getByLabel("模型來源").selectOption("classifier");
  await panel.getByLabel("匯入本機 PyTorch 分類模型").setInputFiles(checkpoint);
  await expect(panel.getByLabel("模型檔案路徑")).toHaveValue("fixture classifier.pth");
  await panel.getByRole("button", { name: "試跑並預覽此圖" }).click();
  await expect(panel.getByText("NG · 100%")).toBeVisible({timeout: 20_000});
  expect(JSON.parse(await readFile(sidecar, "utf8"))).toEqual(original);
  await panel.getByRole("button", { name: "全部採納", exact:true }).click();
  await panel.getByRole("button", { name: "套用到 1 張影像" }).click();
  await expect(panel.getByText(/已套用 1 張（1 個分類）/)).toBeVisible();
  const saved = JSON.parse(await readFile(sidecar, "utf8"));
  expect(saved).toMatchObject({ ...original, flags: { human: true, classification: "NG" } });
  expect(saved.flags.confidence).toBeGreaterThan(0.99);
  expect(await readFile(image)).toEqual(imageBytes);

  await stopLocalService();
  serviceProcess = await startLocalService();
  await page.reload();
  await expect(page.getByLabel("分類結果")).toHaveValue("NG");
  await expect(page.getByLabel("第 1 個框選類別")).toHaveValue("scratch");
});

test("runs real local YOLO CPU pre-labeling through the NativeApp same-origin React host", async ({ page }) => {
  const modelPath = process.env.ANNOTATION_E2E_YOLO_MODEL;
  const imagePath = process.env.ANNOTATION_E2E_YOLO_IMAGE;
  test.skip(!modelPath || !imagePath, "Set ANNOTATION_E2E_YOLO_MODEL and ANNOTATION_E2E_YOLO_IMAGE to run real model inference");
  test.setTimeout(180_000);
  if (!modelPath || !imagePath) return;

  await stopLocalService();
  temporaryRoot = await mkdtemp(join(tmpdir(), "annotation-real-yolo-e2e-"));
  temporaryRoots.push(temporaryRoot);
  appDataDir = join(temporaryRoot, "app data");
  sourceDir = join(temporaryRoot, "model dataset");
  await mkdir(sourceDir, { recursive: true });
  const imageName = imagePath.split(/[\\/]/).at(-1) || "inference-image.jpg";
  const imageBytes = await readFile(imagePath);
  const originalImageHash = createHash("sha256").update(imageBytes).digest("hex");
  await writeFile(join(sourceDir, imageName), imageBytes);
  const modelBytes = await readFile(modelPath);
  const modelHash = createHash("sha256").update(modelBytes).digest("hex");
  servicePort = await freeLoopbackPort();
  serviceProcess = await startLocalService();
  const origin = `http://127.0.0.1:${servicePort}`;
  const apiOrigins: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname.startsWith("/api/")) apiOrigins.push(url.origin);
  });
  await page.addInitScript((selectedPath: string) => {
    Object.defineProperty(window, "NATIVEAPP_LOCAL_API", { configurable: true, value: "" });
    Object.defineProperty(window, "cimHost", {
      configurable: true,
      value: {
        chooseFile: async (options: { properties: string[] }) => {
          const hostWindow = window as Window & { __nativeAppPickerCalls?: string[][] };
          (hostWindow.__nativeAppPickerCalls ??= []).push(options.properties);
          return { canceled: false, paths: [selectedPath] };
        },
      },
    });
  }, sourceDir);

  await page.goto(origin);
  await page.getByRole("navigation", { name: "工作流程" }).getByRole("button", { name: "資料集" }).click();
  await page.getByRole("button", { name: "選擇影像資料夾…" }).click();
  await expect(page.getByLabel("資料夾路徑")).toHaveValue(sourceDir);
  await page.getByRole("button", { name: /開啟資料夾並開始標注/ }).click();
  await expect(page.getByRole("heading", { name: "標注工作台" })).toBeVisible();
  expect(await page.evaluate(() => (window as Window & { __nativeAppPickerCalls?: string[][] }).__nativeAppPickerCalls))
    .toEqual([["openDirectory"]]);

  await page.getByRole("tab", { name: "AI 預標注" }).click();
  await page.getByLabel("匯入本機 YOLO 模型").setInputFiles({
    name: modelPath.split(/[\\/]/).at(-1) || "local-model.pt",
    mimeType: "application/octet-stream",
    buffer: modelBytes,
  });
  const modelField = page.getByRole("textbox", { name: "模型檔案路徑" });
  await expect(modelField).toHaveValue(modelPath.split(/[\\/]/).at(-1) || "local-model.pt");
  expect(await modelField.inputValue()).not.toContain(temporaryRoot);
  await expect(page.getByText(/本機模型 .* 已保存至 ANnoTation App data/)).toBeVisible();
  expect(await readFile(join(appDataDir, "models", "yolo", `${modelHash}.pt`))).toEqual(modelBytes);

  await page.getByRole("button", { name: "試跑並預覽此圖" }).click();
  await expect(page.getByText(/模型預覽：\d+ 個建議/)).toBeVisible({ timeout: 150_000 });
  const sidecarPath = join(sourceDir, imageName.replace(/\.[^.]+$/, ".json"));
  await expect(readFile(sidecarPath)).rejects.toMatchObject({ code: "ENOENT" });
  await page.getByRole("button", { name: "全部採納", exact:true }).click();
  await page.getByRole("button", { name: "套用到 1 張影像" }).click();
  const completion = page.getByText(/已套用 1 張（\d+ 個建議）/);
  await expect(completion).toBeVisible({ timeout: 150_000 });
  const detectedCount = Number((await completion.textContent())?.match(/（(\d+) 個建議/)?.[1] ?? 0);
  expect(detectedCount).toBeGreaterThan(0);

  const savedSidecarBytes = await readFile(sidecarPath);
  const sidecar = JSON.parse(savedSidecarBytes.toString("utf8")) as {
    imageHeight: number;
    imageWidth: number;
    shapes: Array<{ label: string; score: number; shape_type: string }>;
  };
  expect(sidecar.imageHeight).toBeGreaterThan(0);
  expect(sidecar.imageWidth).toBeGreaterThan(0);
  expect(sidecar.shapes).toHaveLength(detectedCount);
  expect(sidecar.shapes.every((shape) => shape.label && shape.score > 0 && shape.shape_type === "rectangle")).toBe(true);
  expect(apiOrigins.length).toBeGreaterThan(0);
  expect(new Set(apiOrigins)).toEqual(new Set([origin]));

  const previousServicePid = serviceProcess?.pid;
  await stopLocalService();
  serviceProcess = await startLocalService();
  expect(serviceProcess.pid).not.toBe(previousServicePid);
  await page.reload();
  await expect(page.getByRole("heading", { name: "標注工作台" })).toBeVisible();
  await expect(page.getByRole("button", { name: new RegExp(imageName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")) })).toBeVisible();
  await expect(page.locator('.box-list select[aria-label^="第 "]')).toHaveCount(detectedCount);
  expect(await readFile(sidecarPath)).toEqual(savedSidecarBytes);
  expect(createHash("sha256").update(await readFile(join(sourceDir, imageName))).digest("hex")).toBe(originalImageHash);
  expect(await readFile(join(appDataDir, "models", "yolo", `${modelHash}.pt`))).toEqual(modelBytes);
});

test("loads queue thumbnails on scroll, separates duplicate names, and keeps a fallback", async ({ page }) => {
  test.setTimeout(60_000);
  temporaryRoot = await mkdtemp(join(tmpdir(), "annotation-thumbnails-e2e-"));
  temporaryRoots.push(temporaryRoot);
  appDataDir = join(temporaryRoot, "app data");
  sourceDir = join(temporaryRoot, "dataset");
  for (const [folder, color] of [["first", "#ff0000"], ["second", "#0000ff"]]) {
    const payload = await page.evaluate((fill) => {
      const image = document.createElement("canvas");
      image.width = 640;
      image.height = 320;
      const context = image.getContext("2d")!;
      context.fillStyle = fill;
      context.fillRect(0, 0, image.width, image.height);
      return image.toDataURL("image/png").split(",")[1];
    }, color);
    await mkdir(join(sourceDir, folder), { recursive: true });
    await writeFile(join(sourceDir, folder, "same.png"), Buffer.from(payload, "base64"));
  }
  const validImage = await readFile(join(sourceDir, "second", "same.png"));
  for (let n = 0; n < 16; n += 1) {
    await writeFile(join(sourceDir, `zz-lazy-${String(n).padStart(2, "0")}.png`), validImage);
  }

  servicePort = await freeLoopbackPort();
  serviceProcess = await startLocalService();
  await page.goto(`http://127.0.0.1:${servicePort}`);
  const workflow = page.getByRole("navigation", { name: "工作流程" });
  await workflow.getByRole("button", { name: "資料集" }).click();
  await page.getByLabel("資料夾路徑").fill(sourceDir);
  await page.getByRole("button", { name: /開啟資料夾並開始標注/ }).click();

  const rows = page.locator(".item-list").getByRole("button", { name: /same\.png/ });
  await expect(rows).toHaveCount(2);
  await expect(rows.locator(".item-relative-folder")).toHaveText(["first/", "second/"]);
  function readThumbnailColor(row: Locator): Promise<string | null> {
    return row.locator(".item-thumb img").evaluate((image: HTMLImageElement) => {
      if (image.naturalWidth !== 160) return null;
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 1;
      const context = canvas.getContext("2d")!;
      context.drawImage(image, 0, 0, 1, 1);
      const [red, , blue] = context.getImageData(0, 0, 1, 1).data;
      return red > blue ? "red" : "blue";
    });
  }
  for (const [index, color] of ["red", "blue"].entries()) {
    const row = rows.nth(index);
    await row.scrollIntoViewIfNeeded();
    await expect.poll(() => readThumbnailColor(row)).toBe(color);
  }

  const row = (n: number) => page.locator(".item-list").getByRole("button", { name: new RegExp(`zz-lazy-${n}\\.png`) });
  const deferred = row(14);
  await expect(deferred.locator(".thumb-placeholder")).toHaveCount(1);
  await writeFile(join(sourceDir, "zz-lazy-15.png"), "broken fixture");
  const badThumbnail = page.waitForResponse((response) => response.url().endsWith("/thumbnail") && response.status() === 422);
  await deferred.scrollIntoViewIfNeeded();
  await expect(deferred.locator(".item-thumb img")).toBeVisible();
  await row(15).scrollIntoViewIfNeeded();
  await badThumbnail;
  await expect(row(15).locator(".thumb-placeholder")).toBeVisible();
  await expect(row(15)).toBeEnabled();
  await expect(page.getByRole("alert")).toHaveCount(0);
  await page.getByLabel("搜尋影像名稱或資料夾").fill("second\\same.png");
  await expect(rows).toHaveCount(1);
  await expect(rows.locator(".item-relative-folder")).toHaveText("second/");
  await rows.first().click();
  await page.getByRole("button", { name: "專注畫布" }).click();
  await expect(rows).toBeHidden();
  await expect(page.locator(".image-header .crumbs")).toHaveAttribute("title", "second/same.png");
  await expect(page.locator(".image-header .image-folder")).toHaveText("second/");
  await page.getByRole("button", { name: "還原工作台" }).click();
  await writeFile(join(sourceDir, "second", "same.png"), await readFile(join(sourceDir, "first", "same.png")));
  await page.getByRole("button", { name: /重新掃描/ }).click();
  await expect.poll(() => readThumbnailColor(rows.first())).toBe("red");
  await workflow.getByRole("button", { name: "審核" }).click();
  await page.getByRole("button", { name: "逐張審核" }).click();
  await page.getByRole("checkbox", { name: "保存後自動開啟下一張" }).check();
  await page.getByRole("button", { name: "核准標注" }).click();
  await expect(page.locator(".review-return")).toContainText("second/same.png");
});

test("renders every supported local image format and honors recursive scanning", async ({ page }) => {
  test.setTimeout(60_000);
  temporaryRoot = await mkdtemp(join(tmpdir(), "annotation-format-matrix-e2e-"));
  temporaryRoots.push(temporaryRoot);
  appDataDir = join(temporaryRoot, "app data");
  sourceDir = join(temporaryRoot, "format dataset");
  const fixtureDir = join(E2E_DIR, "fixtures", "image-format-matrix");
  await cp(fixtureDir, sourceDir, { recursive: true });
  const fileNames = [
    "root-0.jpg",
    "root-1.jpeg",
    "root-2.png",
    "root-3.bmp",
    "root-4.webp",
    "root-5.tif",
    "root-6.tiff",
    "UPPER.PNG",
    join("nested", "nested.jpeg"),
    "ignore.gif",
    "notes.txt",
  ];
  const originalHashes = new Map(
    await Promise.all(fileNames.map(async (name) => [
      name,
      createHash("sha256").update(await readFile(join(sourceDir, name))).digest("hex"),
    ] as const)),
  );
  servicePort = await freeLoopbackPort();
  serviceProcess = await startLocalService();
  await page.goto(`http://127.0.0.1:${servicePort}`);
  const workflow = page.getByRole("navigation", { name: "工作流程" });
  const currentDataset = page.getByRole("combobox", { name: "目前資料集" }).locator("option:checked");
  await workflow.getByRole("button", { name: "資料集" }).click();
  await page.getByLabel("資料夾路徑").fill(sourceDir);
  await page.getByRole("checkbox", { name: "包含子資料夾" }).check();
  await page.getByRole("button", { name: "掃描預覽" }).click();
  const preview = page.getByRole("region", { name: "資料來源掃描結果" });
  await expect(preview.getByRole("status")).toContainText("9 張符合條件");
  await expect(preview).toContainText("nested/nested.jpeg");
  await expect(preview.locator("img")).toHaveCount(9);
  await page.getByRole("button", { name: /開啟資料夾並開始標注/ }).click();

  await expect(page.getByRole("heading", { name: "標注工作台" })).toBeVisible();
  await expect(currentDataset).toHaveText(`${basename(sourceDir)} · 9 張`);
  for (const name of fileNames.slice(0, 9)) {
    const displayName = name.split(/[\\/]/).pop() ?? name;
    const button = page.getByRole("button", { name: new RegExp(displayName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")) });
    await expect(button).toBeVisible();
    await button.click();
    const canvas = page.getByLabel("圖片與標注框");
    await expect(canvas).toBeVisible();
    await expect.poll(() => canvas.evaluate((element: HTMLCanvasElement) => [element.width, element.height])).toEqual([16, 12]);
  }
  await expect(page.getByRole("button", { name: /ignore\.gif/ })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /notes\.txt/ })).toHaveCount(0);
  for (const name of fileNames) {
    expect(createHash("sha256").update(await readFile(join(sourceDir, name))).digest("hex")).toBe(originalHashes.get(name));
  }

  await workflow.getByRole("button", { name: "資料集" }).click();
  await page.getByLabel("資料夾路徑").fill(sourceDir);
  await page.getByRole("checkbox", { name: "包含子資料夾" }).uncheck();
  await page.getByRole("button", { name: /開啟資料夾並開始標注/ }).click();
  await expect(page.getByRole("heading", { name: "標注工作台" })).toBeVisible();
  await expect(currentDataset).toHaveText(`${basename(sourceDir)} · 8 張`);
  await expect(page.getByRole("button", { name: /root-0\.jpg/ })).toBeVisible();
  await expect(page.getByRole("button", { name: /UPPER\.PNG/ })).toBeVisible();
  await expect(page.getByRole("button", { name: /nested\.jpeg/ })).toHaveCount(0);
  for (const name of fileNames) {
    expect(createHash("sha256").update(await readFile(join(sourceDir, name))).digest("hex")).toBe(originalHashes.get(name));
  }
});

test("filters scored objects and restores per-workspace settings after a service port changes", async ({ page }) => {
  test.setTimeout(60_000);
  await stopLocalService();
  temporaryRoot = await mkdtemp(join(tmpdir(), "annotation-confidence-e2e-"));
  temporaryRoots.push(temporaryRoot);
  appDataDir = join(temporaryRoot, "app data");
  sourceDir = join(temporaryRoot, "scored images");
  await mkdir(sourceDir);
  const scores = [0.9, 0.2, 0, null, 0.2];
  const image = await readFile(join(E2E_DIR, "fixtures", "image-format-matrix", "root-2.png"));
  for (const [index, score] of scores.entries()) {
    const name = `sample-${index}.png`;
    await writeFile(join(sourceDir, name), image);
    const shape = { label: "defect", shape_type: "rectangle", points: [[1, 1], [8, 8]], ...(score === null ? {} : { score }) };
    await writeFile(join(sourceDir, `sample-${index}.json`), JSON.stringify({ version: "5.5.0", imagePath: name, imageWidth: 16, imageHeight: 12, flags: {}, shapes: [shape] }));
  }
  servicePort = await freeLoopbackPort();
  serviceProcess = await startLocalService();
  await page.goto(`http://127.0.0.1:${servicePort}`);
  await page.getByRole("navigation", { name: "工作流程" }).getByRole("button", { name: "資料集", exact: true }).click();
  await page.getByLabel("資料夾路徑").fill(sourceDir);
  await page.getByRole("button", { name: /開啟資料夾並開始標注/ }).click();
  await page.getByRole("button", { name: "篩選與排序" }).click();
  const filter = page.getByRole("combobox", { name: "物件模型分數" });
  await expect(filter).toBeEnabled();
  await filter.selectOption("percentile");
  await expect(page.getByLabel("最低影像比例")).toHaveValue("20");
  await page.getByLabel("最低影像比例").fill("50");
  await expect(page.getByLabel("最低影像比例")).toHaveValue("50");
  await expect(page.getByText("3 張符合條件")).toBeVisible();
  await expect(page.getByRole("button", { name: /sample-2\.png/ })).toContainText("最低分 0%");
  await expect(page.getByRole("button", { name: /sample-1\.png/ })).toBeVisible();
  await expect(page.getByRole("button", { name: /sample-4\.png/ })).toBeVisible();
  const rows = page.locator(".item-list .item-row");
  await expect(rows.nth(0)).toContainText("sample-2.png");
  await expect(rows.nth(1)).toContainText("sample-1.png");
  await page.getByRole("button", { name: "下一張影像" }).click();
  await expect(page.getByRole("button", { name: /sample-2\.png/ })).toHaveAttribute("aria-current", "true");
  await filter.selectOption("threshold");
  const saved = page.waitForResponse((response) => response.url().includes("/confidence-preferences") && response.request().method() === "POST" && response.request().postData()?.includes('"threshold":30') === true);
  await page.getByLabel("分數門檻").fill("30");
  expect((await saved).ok()).toBeTruthy();
  await expect(page.getByText("3 張符合條件")).toBeVisible();
  await expect(page.getByRole("button", { name: /sample-1\.png/ })).toContainText("1 個低分物件");
  await stopLocalService();
  servicePort = await freeLoopbackPort();
  serviceProcess = await startLocalService();
  await page.goto(`http://127.0.0.1:${servicePort}`);
  await page.getByRole("button", { name: "篩選與排序" }).click();
  await expect(page.getByRole("combobox", { name: "物件模型分數" })).toHaveValue("threshold");
  await expect(page.getByLabel("分數門檻")).toHaveValue("30");
  await expect(page.getByText("3 張符合條件")).toBeVisible();
  const previousWorkspace = await page.getByRole("combobox", { name: "目前資料集" }).inputValue();
  await page.getByRole("navigation", { name: "工作流程" }).getByRole("button", { name: "資料集", exact: true }).click();
  await page.getByLabel("資料夾路徑").fill(sourceDir);
  await page.getByRole("button", { name: /開啟資料夾並開始標注/ }).click();
  await expect(page.getByRole("combobox", { name: "目前資料集" })).not.toHaveValue(previousWorkspace);
  await expect(page.getByRole("combobox", { name: "物件模型分數" })).toHaveValue("threshold");
  await expect(page.getByLabel("分數門檻")).toHaveValue("30");
  await page.getByRole("combobox", { name: "物件模型分數" }).selectOption("unscored");
  await expect(page.getByText("1 張符合條件")).toBeVisible();
  await expect(page.getByRole("button", { name: /sample-3\.png/ })).toContainText("無物件分數");
});

test("finds objects in an inclusive custom score range and restores it after restart", async ({ page }) => {
  test.setTimeout(60_000);
  await stopLocalService();
  temporaryRoot = await mkdtemp(join(tmpdir(), "annotation-score-range-e2e-"));
  temporaryRoots.push(temporaryRoot);
  appDataDir = join(temporaryRoot, "app data");
  sourceDir = join(temporaryRoot, "range images");
  await mkdir(sourceDir);
  const fixtures: Array<[string, Array<number | null>]> = [
    ["lower", [0.4]], ["upper", [0.6]], ["mixed", [0.1, 0.55]],
    ["above", [0.61]], ["unscored", [null]], ["multiple", [0.45, 0.55]], ["exact", [0.5]],
  ];
  const image = await readFile(join(E2E_DIR, "fixtures", "image-format-matrix", "root-2.png"));
  for (const [name, scores] of fixtures) {
    await writeFile(join(sourceDir, `${name}.png`), image);
    const shapes = scores.map((score) => ({ label: "defect", shape_type: "rectangle", points: [[1, 1], [8, 8]], ...(score === null ? {} : { score }) }));
    await writeFile(join(sourceDir, `${name}.json`), JSON.stringify({ version: "5.5.0", imagePath: `${name}.png`, imageWidth: 16, imageHeight: 12, flags: {}, shapes }));
  }
  servicePort = await freeLoopbackPort();
  serviceProcess = await startLocalService();
  await page.goto(`http://127.0.0.1:${servicePort}`);
  await page.getByRole("navigation", { name: "工作流程" }).getByRole("button", { name: "資料集", exact: true }).click();
  await page.getByLabel("資料夾路徑").fill(sourceDir);
  await page.getByRole("button", { name: /開啟資料夾並開始標注/ }).click();
  await page.getByRole("button", { name: "篩選與排序" }).click();
  const filter = page.getByRole("combobox", { name: "物件模型分數" });
  await expect(filter).toBeEnabled();
  await filter.selectOption("range");
  await expect(page.getByLabel("區間下限")).toHaveValue("40");
  await expect(page.getByLabel("區間上限")).toHaveValue("60");
  await expect(page.getByText("5 張符合條件")).toBeVisible();
  await expect(page.getByRole("button", { name: /lower\.png/ })).toBeVisible();
  await expect(page.getByRole("button", { name: /upper\.png/ })).toBeVisible();
  await expect(page.getByRole("button", { name: /mixed\.png/ })).toContainText("區間最低 55%");
  await expect(page.getByRole("button", { name: /above\.png/ })).toHaveCount(0);
  await page.getByRole("combobox", { name: "物件分數排序" }).selectOption("lowest");
  await expect(page.locator(".item-list .item-row").first()).toContainText("lower.png");
  await page.getByLabel("區間下限").fill("50");
  await page.getByLabel("區間上限").fill("55");
  await expect(page.getByText("5 張符合條件")).toBeVisible();
  const saved = page.waitForResponse((response) => response.url().includes("/confidence-preferences") && response.request().method() === "POST" && response.request().postData()?.includes('"rangeMax":55') === true);
  await page.getByRole("button", { name: "套用區間" }).click();
  expect((await saved).ok()).toBeTruthy();
  await expect(page.getByText("3 張符合條件")).toBeVisible();
  await expect(page.getByRole("button", { name: /mixed\.png/ })).toBeVisible();
  await expect(page.getByRole("button", { name: /exact\.png/ })).toBeVisible();
  await expect(page.getByRole("button", { name: /multiple\.png/ })).toBeVisible();
  await stopLocalService();
  servicePort = await freeLoopbackPort();
  serviceProcess = await startLocalService();
  await page.goto(`http://127.0.0.1:${servicePort}`);
  await page.getByRole("button", { name: "篩選與排序" }).click();
  await expect(page.getByRole("combobox", { name: "物件模型分數" })).toHaveValue("range");
  await expect(page.getByLabel("區間下限")).toHaveValue("50");
  await expect(page.getByLabel("區間上限")).toHaveValue("55");
  await expect(page.getByText("3 張符合條件")).toBeVisible();
});

test("keeps recent datasets accessible without an imported image preview", async ({ page }) => {
  test.setTimeout(40_000);
  await stopLocalService();
  temporaryRoot = await mkdtemp(join(tmpdir(), "annotation-imported-preview-e2e-"));
  temporaryRoots.push(temporaryRoot);
  appDataDir = join(temporaryRoot, "app data");
  sourceDir = join(temporaryRoot, "dataset");
  await mkdir(sourceDir);
  const names = Array.from({ length: 22 }, (_, index) => `panel-${String(index + 1).padStart(2, "0")}.png`);
  const pixels = await readFile(join(E2E_DIR, "fixtures", "image-format-matrix", "root-2.png"));
  await Promise.all(names.map((name) => writeFile(join(sourceDir, name), pixels)));
  servicePort = await freeLoopbackPort();
  serviceProcess = await startLocalService();
  await page.goto(`http://127.0.0.1:${servicePort}`);

  const workflow = page.getByRole("navigation", { name: "工作流程" });
  const sourceStage = workflow.getByRole("button", { name: "資料集", exact: true });
  await sourceStage.click();
  await page.getByLabel("資料夾路徑").fill(sourceDir);
  await page.getByRole("button", { name: "掃描預覽" }).click();
  const scan = page.getByRole("region", { name: "資料來源掃描結果" });
  await expect(scan).toContainText("匯入前掃描結果");
  await expect(scan).toContainText("22 張符合條件");
  await expect(scan.locator("img")).toHaveCount(12);

  await page.getByRole("button", { name: /開啟資料夾並開始標注/ }).click();
  await expect(page.getByRole("heading", { name: "標注工作台" })).toBeVisible();
  await expect(page.getByRole("combobox", { name: "目前資料集" }).locator("option:checked")).toHaveText("dataset · 22 張");
  await writeFile(join(sourceDir, "panel-00-after.png"), pixels);

  await sourceStage.click();
  await page.getByRole("button", { name: "資料來源", exact: true }).click();
  await expect(page.getByText("預覽已匯入影像", { exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /dataset.*22 張/ })).toBeVisible();

  await page.getByLabel("資料夾路徑").fill(sourceDir);
  await page.getByRole("button", { name: "掃描預覽" }).click();
  await expect(scan).toContainText("23 張符合條件");
  await expect(scan).toContainText("panel-00-after.png");
  await expect(page.getByText("預覽已匯入影像", { exact: true })).toHaveCount(0);
});

test("previews label merge impact before the real service rewrites sidecars", async ({ page }) => {
  test.setTimeout(40_000);
  await stopLocalService();
  temporaryRoot = await mkdtemp(join(tmpdir(), "annotation-label-merge-e2e-"));
  temporaryRoots.push(temporaryRoot);
  appDataDir = join(temporaryRoot, "app data");
  sourceDir = join(temporaryRoot, "dataset");
  await mkdir(sourceDir, { recursive: true });

  const labels = [
    ["panel-a", "scratch"],
    ["panel-b", "dent"],
    ["panel-target", "stain"],
  ] as const;
  for (const [stem, label] of labels) {
    await writeFile(join(sourceDir, stem + ".png"), PNG_FIXTURE);
    await writeFile(join(sourceDir, stem + ".json"), JSON.stringify({
      version: "2.4.0",
      flags: {},
      shapes: [{
        label,
        points: [[2, 2], [24, 24]],
        group_id: null,
        description: "",
        shape_type: "rectangle",
        flags: {},
      }],
      imagePath: stem + ".png",
      imageData: null,
      imageHeight: 48,
      imageWidth: 64,
    }, null, 2));
  }
  servicePort = await freeLoopbackPort();
  serviceProcess = await startLocalService();
  const origin = "http://127.0.0.1:" + servicePort;

  await page.goto(origin);
  const workflow = page.getByRole("navigation", { name: "工作流程" });
  await workflow.getByRole("button", { name: "資料集" }).click();
  await page.getByLabel("資料夾路徑").fill(sourceDir);
  await page.getByRole("button", { name: /開啟資料夾並開始標注/ }).click();
  await expect(page.getByRole("heading", { name: "標注工作台" })).toBeVisible();
  await page.getByRole("button", { name: /panel-a\.png/ }).click();
  await expect(page.getByLabel("第 1 個框選類別")).toHaveValue("scratch");
  await workflow.getByRole("button", { name: "資料集" }).click();
  await page.getByRole("button", { name: "標籤管理" }).click();
  await expect(page.getByRole("heading", { name: "標籤使用狀況" })).toBeVisible();

  await page.getByLabel("選擇要合併的標籤").selectOption(["scratch", "dent"]);
  await page.getByLabel("合併後保留的標籤").selectOption("stain");
  const preview = page.getByTestId("merge-impact-preview");
  await expect(preview).toContainText("修改 2 次標注檔案");
  await expect(preview).toContainText("2 個框與 0 個圖片分類值");
  await expect(preview).toContainText("目標「stain」目前有 1 張圖片");

  const dialogMessages: string[] = [];
  const dismissDialog = async (dialog: import("@playwright/test").Dialog) => {
    dialogMessages.push(dialog.message());
    await dialog.dismiss();
  };
  page.on("dialog", dismissDialog);
  await page.getByRole("button", { name: "合併選取標籤" }).click();
  expect(dialogMessages[0]).toContain("2 次標注檔案");
  await expect(preview).toBeVisible();
  page.off("dialog", dismissDialog);

  let confirmationMessage = "";
  page.once("dialog", async (dialog) => {
    confirmationMessage = dialog.message();
    await dialog.accept();
  });
  await page.getByRole("button", { name: "合併選取標籤" }).click();
  expect(confirmationMessage).toContain("scratch、dent");
  await expect(page.locator(".label-table-row")).toHaveCount(1);
  await expect(page.locator(".label-table-row")).toContainText("stain");

  for (const stem of ["panel-a", "panel-b", "panel-target"]) {
    const saved = JSON.parse(await readFile(join(sourceDir, stem + ".json"), "utf8")) as {
      shapes: Array<{ label: string }>;
    };
    expect(saved.shapes.map((shape) => shape.label)).toEqual(["stain"]);
  }

  await workflow.getByRole("button", { name: "標注工作台" }).click();
  await expect(page.getByRole("button", { name: /panel-a\.png/ })).toHaveAttribute("aria-current", "true");
  await expect(page.getByLabel("第 1 個框選類別")).toHaveValue("stain");
  await page.getByRole("button", { name: "選取第 1 個框選" }).click();
  await page.getByLabel("圖片與標注框").press("ArrowRight");
  await page.getByRole("button", { name: "保存標注", exact: true }).click();
  await expect(page.locator(".save-state")).toHaveText("已同步");
  expect(JSON.parse(await readFile(join(sourceDir, "panel-a.json"), "utf8")).shapes[0]).toMatchObject({
    label: "stain", points: [[3, 2], [25, 24]],
  });
});

test("draws a label inherited from a sibling annotation when the workspace has no configured classes", async ({ page }) => {
  test.setTimeout(30_000);
  await stopLocalService();
  temporaryRoot = await mkdtemp(join(tmpdir(), "annotation-sibling-labels-e2e-"));
  temporaryRoots.push(temporaryRoot);
  appDataDir = join(temporaryRoot, "app data");
  sourceDir = join(temporaryRoot, "dataset");
  const line = join(sourceDir, "line");
  const unrelated = join(sourceDir, "unrelated");
  await mkdir(line, { recursive: true });
  await mkdir(unrelated, { recursive: true });
  await writeFile(join(line, "source.png"), PNG_FIXTURE);
  await writeFile(join(line, "target.png"), PNG_FIXTURE);
  await writeFile(join(unrelated, "source.png"), PNG_FIXTURE);
  const shape = (label: string) => ({ shape_type: "rectangle", label, points: [[4, 4], [14, 18]] });
  await writeFile(join(line, "source.json"), JSON.stringify({ imagePath: "source.png", shapes: [shape("scratch"), shape("dent")] }));
  await writeFile(join(unrelated, "source.json"), JSON.stringify({ imagePath: "source.png", shapes: [shape("other-line")] }));

  servicePort = await freeLoopbackPort();
  serviceProcess = await startLocalService();
  await page.goto(`http://127.0.0.1:${servicePort}`);
  const workflow = page.getByRole("navigation", { name: "工作流程" });
  await workflow.getByRole("button", { name: "資料集" }).click();
  await page.getByLabel("資料夾路徑").fill(sourceDir);
  await page.getByRole("button", { name: /開啟資料夾並開始標注/ }).click();
  await page.getByLabel("搜尋影像名稱或資料夾").fill("target.png");
  await page.getByRole("button", { name: /target\.png/ }).click();
  const canvas = page.getByLabel("圖片與標注框");
  const picker = page.getByLabel("目前類別");
  await expect(picker.getByRole("option")).toHaveText(["scratch", "dent"]);
  await expect(page.getByLabel("第 1 個框選類別")).toHaveCount(0);
  await canvas.press("2");
  await expect(picker).toHaveValue("dent");
  const bounds = await canvas.boundingBox();
  if (!bounds) throw new Error("The selected canvas is unavailable.");
  await page.mouse.move(bounds.x + bounds.width * .2, bounds.y + bounds.height * .2);
  await page.mouse.down();
  await page.mouse.move(bounds.x + bounds.width * .6, bounds.y + bounds.height * .6);
  await page.mouse.up();
  await expect(page.getByLabel("第 1 個框選類別")).toHaveValue("dent");
  await page.getByRole("button", { name: "保存標注", exact: true }).click();
  await expect(page.locator(".save-state")).toHaveText("已同步");
  expect(JSON.parse(await readFile(join(line, "target.json"), "utf8"))).toMatchObject({
    imagePath: "target.png", shapes: [{ label: "dent", shape_type: "rectangle" }],
  });

  await writeFile(join(sourceDir, "data.yaml"), "names: {1: stain, 0: crack}\n");
  await page.reload();
  await page.getByRole("button", { name: /target\.png/ }).click();
  await expect(picker.getByRole("option")).toHaveText(["crack", "stain"]);
  await expect(page.getByLabel("第 1 個框選類別")).toHaveValue("dent");

  await workflow.getByRole("button", { name: "資料集" }).click();
  await page.getByRole("button", { name: "標籤管理" }).click();
  const configured = page.getByLabel("框選標籤");
  await expect(configured).toHaveValue("");
  await configured.fill("manual");
  await page.getByRole("button", { name: /保存工作區設定/ }).click();
  await expect(page.getByText("工作區設定已保存")).toBeVisible();
  await workflow.getByRole("button", { name: "標注工作台" }).click();
  await expect(picker.getByRole("option")).toHaveText(["manual"]);
  await expect(page.getByLabel("第 1 個框選類別")).toHaveValue("dent");
});

test("saves, reopens, reviews and exports JPEG annotations in their displayed EXIF orientation", async ({ page }) => {
  test.setTimeout(40_000);
  await stopLocalService();
  temporaryRoot = await mkdtemp(join(tmpdir(), "annotation-exif-e2e-"));
  temporaryRoots.push(temporaryRoot);
  appDataDir = join(temporaryRoot, "app data");
  sourceDir = join(temporaryRoot, "source");
  exportDir = join(temporaryRoot, "export");
  await mkdir(sourceDir, { recursive: true });
  const python = process.env.ANNOTATION_PYTHON ?? (process.platform === "win32" ? "py" : "python3");
  const pythonArgs = !process.env.ANNOTATION_PYTHON && process.platform === "win32" ? ["-3.14"] : [];
  const jpeg = execFileSync(python, [...pythonArgs, "-c", `
import io, sys
from PIL import Image, ImageDraw
image = Image.new('RGB', (80, 40), '#335577')
ImageDraw.Draw(image).rectangle((0, 0, 24, 18), fill='#ef7e66')
exif = image.getexif()
exif[274] = 6
out = io.BytesIO()
image.save(out, format='JPEG', exif=exif)
sys.stdout.buffer.write(out.getvalue())
`]);
  await writeFile(join(sourceDir, "legacy.jpg"), jpeg);
  await writeFile(join(sourceDir, "new.jpg"), jpeg);
  await writeFile(join(sourceDir, "legacy.json"), JSON.stringify({ imagePath: "legacy.jpg", imageWidth: 40, imageHeight: 80,
    shapes: [{ shape_type: "rectangle", label: "scratch", points: [[5, 50], [20, 60]] }],
  }));
  servicePort = await freeLoopbackPort();
  serviceProcess = await startLocalService();
  await page.goto(`http://127.0.0.1:${servicePort}`);
  const workflow = page.getByRole("navigation", { name: "工作流程" });
  await workflow.getByRole("button", { name: "資料集" }).click();
  await page.getByLabel("資料夾路徑").fill(sourceDir);
  await page.getByRole("button", { name: /開啟資料夾並開始標注/ }).click();
  const canvas = page.getByLabel("圖片與標注框");
  await expect(canvas).toHaveAttribute("width", "40");
  await expect(canvas).toHaveAttribute("height", "80");
  await expect(page.getByLabel("第 1 個框選類別")).toHaveValue("scratch");
  await page.getByRole("button", { name: "選取第 1 個框選" }).click();
  await canvas.press("ArrowRight");
  const save = page.getByRole("button", { name: "保存標注", exact: true });
  await save.click();
  await expect(page.locator(".save-state")).toHaveText("已同步");
  expect(JSON.parse(await readFile(join(sourceDir, "legacy.json"), "utf8"))).toMatchObject({
    imageWidth: 40, imageHeight: 80, shapes: [{ label: "scratch", points: [[6, 50], [21, 60]] }],
  });

  const newImage = page.getByRole("button", { name: /new\.jpg/ });
  await newImage.click();
  await expect(canvas).toHaveAttribute("height", "80");
  const bounds = await canvas.boundingBox();
  if (!bounds) throw new Error("The rotated canvas has no visible bounds.");
  await page.mouse.move(bounds.x + bounds.width * .125, bounds.y + bounds.height * .625);
  await page.mouse.down();
  await page.mouse.move(bounds.x + bounds.width * .5, bounds.y + bounds.height * .75);
  await page.mouse.up();
  await save.click();
  await expect(page.locator(".save-state")).toHaveText("已同步");
  const newSidecar = JSON.parse(await readFile(join(sourceDir, "new.json"), "utf8"));
  expect(newSidecar).toMatchObject({ imageWidth: 40, imageHeight: 80 });
  expect(newSidecar.shapes[0].points[0][1]).toBeGreaterThan(40);
  await page.reload();
  await newImage.click();
  await expect(canvas).toHaveAttribute("height", "80");
  await expect(page.getByLabel("第 1 個框選類別")).toBeVisible();

  await workflow.getByRole("button", { name: "審核" }).click();
  const reviewImage = page.getByRole("button", { name: "詳細檢視 legacy.jpg" });
  await expect(reviewImage.locator("svg")).toHaveAttribute("viewBox", "0 0 40 80");
  await page.getByLabel("我已完成必要抽查與異常處理").check();
  await workflow.getByRole("button", { name: "匯出" }).click();
  await page.getByText("YOLO txt", { exact: true }).click();
  await page.getByLabel("資料夾路徑").fill(exportDir);
  await page.getByRole("button", { name: /檢查並開始匯出/ }).click();
  await expect(page.getByRole("heading", { name: "匯出完成" })).toBeVisible();
  const cocoDirectory = join(exportDir, "coco_json");
  const coco = JSON.parse(await readFile(join(cocoDirectory, "all.json"), "utf8"));
  const legacy = coco.images.find((image: { file_name: string }) => image.file_name.endsWith("/legacy.jpg"));
  expect(legacy).toMatchObject({ width: 40, height: 80 });
  expect(coco.annotations.find((annotation: { image_id: number }) => annotation.image_id === legacy.id).bbox).toEqual([6, 50, 15, 10]);
  const exportedJpeg = join(exportDir, "yolo_txt", "images", "all", "legacy.jpg");
  expect(execFileSync(python, [...pythonArgs, "-c", "from PIL import Image; import sys; im = Image.open(sys.argv[1]); print(im.width, im.height, im.getexif().get(274, 1))", exportedJpeg], { encoding: "utf8" }).trim()).toBe("40 80 1");
  expect(await readFile(join(sourceDir, "legacy.jpg"))).toEqual(jpeg);
  expect(await readFile(join(sourceDir, "new.jpg"))).toEqual(jpeg);
});

test("FND-02B keeps a long drag in one undo step and isolates history between images", async ({ page }) => {
  await stopLocalService();
  temporaryRoot = await mkdtemp(join(tmpdir(), "annotation-history-"));
  temporaryRoots.push(temporaryRoot);
  appDataDir = join(temporaryRoot, "app data");
  sourceDir = join(temporaryRoot, "dataset");
  await mkdir(sourceDir);
  for (const name of ["a.png", "b.png"]) await writeFile(join(sourceDir, name), PNG_FIXTURE);
  servicePort = await freeLoopbackPort();
  serviceProcess = await startLocalService();
  await page.goto(`http://127.0.0.1:${servicePort}`);
  await page.getByRole("navigation", { name: "工作流程" }).getByRole("button", { name: "資料集" }).click();
  await page.getByLabel("資料夾路徑").fill(sourceDir);
  await page.getByRole("button", { name: /開啟資料夾並開始標注/ }).click();
  const canvas = page.getByLabel("圖片與標注框");
  const undo = page.getByRole("button", { name: "復原", exact: true });
  const redo = page.getByRole("button", { name: "重做", exact: true });
  const box = page.getByLabel("第 1 個框選類別");
  await expect(canvas).toBeVisible();
  const bounds = await canvas.boundingBox();
  if (!bounds) throw new Error("Cannot locate the annotation canvas");
  const { x, y, width, height } = bounds;
  await page.mouse.move(x + width * 0.2, y + height * 0.2);
  await page.mouse.down();
  await page.mouse.move(x + width * 0.8, y + height * 0.8, { steps: 30 });
  await expect(undo).toBeDisabled();
  await page.mouse.up();
  await expect(box).toBeVisible();
  await undo.click();
  await expect(box).toHaveCount(0);
  await expect(undo).toBeDisabled();
  await redo.click();
  await expect(box).toBeVisible();
  await page.mouse.move(x + width * 0.5, y + height * 0.5);
  await page.mouse.down();
  await page.mouse.move(x + width * 0.6, y + height * 0.6);
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await undo.click();
  await expect(box).toHaveCount(0);
  await redo.click();
  await page.getByRole("button", { name: "下一張影像" }).click();
  await expect(page.getByRole("button", { name: /b\.png/ })).toHaveAttribute("aria-current", "true");
  await expect(canvas).toBeVisible();
  await expect(undo).toBeDisabled();
  await expect(redo).toBeDisabled();
  await canvas.press("Control+z");
  await expect(box).toHaveCount(0);
  expect(JSON.parse(await readFile(join(sourceDir, "a.json"), "utf8")).shapes).toHaveLength(1);
  expect(await readdir(sourceDir)).not.toContain("b.json");
});

test("FND-02C explains embedded image protection and restores editing on the next image", async ({ page }) => {
  await stopLocalService();
  temporaryRoot = await mkdtemp(join(tmpdir(), "annotation-readonly-"));
  temporaryRoots.push(temporaryRoot);
  appDataDir = join(temporaryRoot, "app data");
  sourceDir = join(temporaryRoot, "dataset");
  await mkdir(sourceDir);
  for (const name of ["a.png", "b.png"]) await writeFile(join(sourceDir, name), PNG_FIXTURE);
  const sidecar = join(sourceDir, "a.json");
  await writeFile(sidecar, JSON.stringify({
    imagePath: "a.png", imageData: PNG_FIXTURE.toString("base64"), shapes: [],
  }));
  const digest = async () => createHash("sha256").update(await readFile(sidecar)).digest("hex");
  const original = await digest();
  servicePort = await freeLoopbackPort();
  serviceProcess = await startLocalService();
  await page.goto(`http://127.0.0.1:${servicePort}`);
  await page.getByRole("navigation", { name: "工作流程" }).getByRole("button", { name: "資料集" }).click();
  await page.getByLabel("資料夾路徑").fill(sourceDir);
  await page.getByRole("button", { name: /開啟資料夾並開始標注/ }).click();
  const add = page.getByRole("button", { name: "新增置中框" });
  await expect(page.locator(".image-meta .save-state")).toHaveText("唯讀");
  await expect(page.getByRole("group", {name:"工作狀態"}).getByText(/含內嵌影像/)).toBeVisible();
  await expect(add).toBeDisabled();
  await page.getByLabel("圖片與標注框").press("Control+s");
  await page.getByRole("button", { name: "下一張影像" }).click();
  await expect(page.getByRole("button", { name: /b\.png/ })).toHaveAttribute("aria-current", "true");
  await expect(add).toBeEnabled();
  await add.click();
  await expect(page.getByLabel("第 1 個框選類別")).toBeVisible();
  expect(await digest()).toBe(original);
});

function waitForItemDetail(editor: Page) {
  return editor.waitForResponse((response) =>
    response.request().method() === "GET" && /^\/api\/manifests\/[^/]+\/items\/[^/]+$/.test(new URL(response.url()).pathname));
}

function waitForAnnotationWrite(editor: Page) {
  return editor.waitForResponse((response) =>
    response.request().method() === "PUT" && response.url().endsWith("/annotation"));
}

function trackWriteVersions(editor: Page) {
  const versions: string[] = [];
  editor.on("request", (request) => {
    if (request.method() === "PUT" && request.url().endsWith("/annotation")) versions.push(request.headers()["if-match"]);
  });
  return versions;
}

async function openFirstItem(page: Page) {
  servicePort = await freeLoopbackPort();
  serviceProcess = await startLocalService();
  await page.goto(`http://127.0.0.1:${servicePort}`);
  await page.getByRole("navigation", { name: "工作流程" }).getByRole("button", { name: "資料集" }).click();
  await page.getByLabel("資料夾路徑").fill(sourceDir);
  const initial = waitForItemDetail(page);
  await page.getByRole("button", { name: /開啟資料夾並開始標注/ }).click();
  const item = await initial;
  const { revision } = await item.json();
  expect(revision).toMatch(/^[0-9a-f]{64}$/);
  return { url: item.url(), revision };
}

test("FND-02A FND-03A rejects a stale second editor and reopens interleaved shapes after service restart", async ({ page, context }) => {
  await stopLocalService();
  temporaryRoot = await mkdtemp(join(tmpdir(), "annotation-interleaved-"));
  temporaryRoots.push(temporaryRoot);
  appDataDir = join(temporaryRoot, "app data");
  sourceDir = join(temporaryRoot, "dataset");
  await mkdir(sourceDir);
  const image = join(sourceDir, "panel.png");
  await writeFile(image, PNG_FIXTURE);
  const imageHash = createHash("sha256").update(await readFile(image)).digest("hex");
  const sidecar = join(sourceDir, "panel.json");
  const a = { label: "dent", shape_type: "rectangle", points: [[1, 3], [8, 9]] };
  const b = { label: "legacy", shape_type: "vendor_curve", points: [[13, 15], [15, 18]], custom: { radius: 3 } };
  const c = { ...a, points: [[20, 15], [31, 24]], group_id: 0, flags: { verified: true }, score: 0.75, id: "external" };
  const input = {
    version: "2.4.0", imagePath: "panel.png", imageWidth: 64, imageHeight: 48, imageData: null,
    flags: { reviewed: false }, metadata: { lot: "42" }, shapes: [a, b, c],
  };
  await writeFile(sidecar, JSON.stringify(input));
  const { url, revision } = await openFirstItem(page);
  const other = await context.newPage();
  const otherWrites = trackWriteVersions(other);
  const secondRead = waitForItemDetail(other);
  await other.goto(page.url());
  const sameItem = await secondRead;
  expect(sameItem.url()).toBe(url);
  expect((await sameItem.json()).revision).toBe(revision);

  const select = page.getByRole("button", { name: "選取第 2 個框選" });
  await select.click();
  await page.getByLabel("圖片與標注框").press("ArrowRight");
  const otherSelect = other.getByRole("button", { name: "選取第 2 個框選" });
  await otherSelect.click();
  await other.getByLabel("圖片與標注框").press("ArrowLeft");
  const firstWrite = waitForAnnotationWrite(page);
  await page.getByRole("button", { name: "保存標注", exact: true }).click();
  const saved = await firstWrite;
  expect(saved.status()).toBe(200);
  expect(saved.request().headers()["if-match"]).toBe(`"${revision}"`);
  const savedRevision = (await saved.json()).revision;
  expect(savedRevision).toMatch(/^[0-9a-f]{64}$/);
  expect(savedRevision).not.toBe(revision);
  await expect(page.getByText("標注已保存")).toBeVisible();
  const expected = { ...input, shapes: [a, b, { ...c, points: [[21, 15], [32, 24]] }] };
  const savedBytes = await readFile(sidecar, "utf8");
  expect(JSON.parse(savedBytes)).toEqual(expected);

  const staleWrite = waitForAnnotationWrite(other);
  await other.getByRole("button", { name: "保存標注", exact: true }).click();
  const rejected = await staleWrite;
  expect(rejected.url()).toBe(saved.url());
  expect(rejected.request().headers()["if-match"]).toBe(`"${revision}"`);
  expect(rejected.status()).toBe(409);
  await expect(otherSelect).toHaveAttribute("aria-pressed", "true");
  await expect(other.locator(".save-state")).toHaveText("尚未儲存");
  await other.getByRole("button", { name: "檢視差異" }).click();
  const dialog = other.getByRole("dialog", { name: /檢視差異/ });
  await expect(dialog.getByRole("row", { name: /#3 · 座標/ }).getByRole("cell")).toHaveText([
    "[[19,15],[30,24]]", "[[21,15],[32,24]]",
  ]);
  await dialog.getByRole("button", { name: "重新載入" }).click();
  await expect(dialog.getByRole("alert")).toContainText("放棄");
  expect(await readFile(sidecar, "utf8")).toBe(savedBytes);
  await dialog.getByRole("button", { name: "確認放棄草稿並重新載入" }).click();
  await expect(dialog).not.toBeVisible();
  await expect(other.locator(".save-state")).toHaveText("已同步");
  await otherSelect.click();
  await expect(other.getByRole("group", { name: "選取框位置與尺寸" })).toContainText("X21");
  await other.close();
  expect(otherWrites).toEqual([`"${revision}"`]);

  await stopLocalService();
  serviceProcess = await startLocalService();
  const detail = waitForItemDetail(page);
  await page.reload();
  const restored = await detail;
  expect(restored.url()).toBe(url);
  const reopened = await restored.json();
  expect(reopened.revision).toBe(savedRevision);
  expect(reopened.annotation.shapes).toEqual(expected.shapes);
  await select.click();
  await expect(page.getByRole("group", { name: "選取框位置與尺寸" })).toContainText("X21");
  expect(await readFile(sidecar, "utf8")).toBe(savedBytes);
  expect(createHash("sha256").update(await readFile(image)).digest("hex")).toBe(imageHash);
});

test("FND-03B a failed disk write stays on the image and one manual retry survives restart", async ({ page }) => {
  await stopLocalService();
  temporaryRoot = await mkdtemp(join(tmpdir(), "annotation-disk-retry-"));
  temporaryRoots.push(temporaryRoot);
  appDataDir = join(temporaryRoot, "app data");
  sourceDir = join(temporaryRoot, "dataset");
  await mkdir(sourceDir);
  const images = ["first.png", "second.png", "third.png"];
  for (const name of images) await writeFile(join(sourceDir, name), PNG_FIXTURE);
  const originalHash = createHash("sha256").update(PNG_FIXTURE).digest("hex");
  const sidecar = join(sourceDir, "first.json");
  const box = { label: "dent", shape_type: "rectangle", points: [[3, 5], [20, 30]] };
  const input = {
    version: "2.4.0", imagePath: images[0], imageWidth: 64, imageHeight: 48,
    imageData: null, flags: { reviewed: true }, shapes: [box],
  };
  await writeFile(sidecar, JSON.stringify(input));
  const { revision } = await openFirstItem(page);
  const writes = trackWriteVersions(page);
  const select = page.getByRole("button", { name: "選取第 1 個框選" });
  const next = page.getByRole("button", { name: "下一張影像" });
  const coords = page.getByRole("group", { name: "選取框位置與尺寸" });
  await page.getByRole("checkbox", { name: "自動保存" }).check();
  await select.click();
  const mode = (await stat(sourceDir)).mode & 0o777;
  try {
    // Only the fixture directory becomes read-only. The service can still read and compare revisions.
    await chmod(sourceDir, 0o555);
    await page.getByLabel("圖片與標注框").press("ArrowRight");
    const failure = waitForAnnotationWrite(page);
    await next.click();
    expect((await failure).status()).toBe(500);
    await expect(page.getByRole("alert")).toContainText("切換圖片前無法保存");
    await page.waitForTimeout(2000); // Two 900 ms autosave intervals must not trigger a retry.
    expect(writes).toEqual([`"${revision}"`]);
    await expect(page.locator(".image-header")).toContainText(images[0]);
    await expect(page.locator(".save-state")).toHaveText("尚未儲存");
    await expect(coords).toContainText("X4");
    const unchanged = await readFile(sidecar, "utf8");
    expect(unchanged).toBe(JSON.stringify(input));
    expect(JSON.parse(unchanged)).toEqual(input);
  } finally {
    await chmod(sourceDir, mode);
  }

  const retry = waitForAnnotationWrite(page);
  await next.click();
  const success = await retry;
  expect(success.status()).toBe(200);
  await expect(page.locator(".image-header")).toContainText(images[1]);
  await expect(page.locator(".save-state")).toHaveText("已同步");
  expect(writes).toEqual([`"${revision}"`, `"${revision}"`]);
  const expected = { ...input, shapes: [{ ...box, points: [[4, 5], [21, 30]] }] };
  expect(JSON.parse(await readFile(sidecar, "utf8"))).toEqual(expected);
  await stopLocalService();
  serviceProcess = await startLocalService();
  await page.reload();
  await page.getByRole("button", { name: /first\.png/ }).click();
  await select.click();
  await expect(coords).toContainText("X4");
  expect(JSON.parse(await readFile(sidecar, "utf8"))).toEqual(expected);
  expect(writes).toHaveLength(2);
  for (const name of images) {
    expect(createHash("sha256").update(await readFile(join(sourceDir, name))).digest("hex")).toBe(originalHash);
  }
});

test("preserves existing polygons when React saves a rectangle edit", async ({ page }) => {
  test.setTimeout(40_000);
  await stopLocalService();
  temporaryRoot = await mkdtemp(join(tmpdir(), "annotation-polygon-preserve-e2e-"));
  temporaryRoots.push(temporaryRoot);
  appDataDir = join(temporaryRoot, "app data");
  sourceDir = join(temporaryRoot, "dataset");
  await mkdir(sourceDir, { recursive: true });
  await writeFile(join(sourceDir, "panel-a.png"), PNG_FIXTURE);
  const polygons = [
    { label: "dent", points: [[4, 4], [20, 4], [20, 20], [4, 20]], shape_type: "polygon", description: "preserve dent" },
    { label: "stain", points: [[24, 26], [36, 26], [36, 40], [24, 40]], shape_type: "polygon", description: "preserve stain" },
  ];
  await writeFile(join(sourceDir, "panel-a.json"), JSON.stringify({
    version: "2.4.0",
    imagePath: "panel-a.png",
    flags: {},
    shapes: polygons.map((shape) => ({
      ...shape,
      group_id: null,
      difficult: false,
      flags: {},
      attributes: {},
    })),
  }));

  servicePort = await freeLoopbackPort();
  serviceProcess = await startLocalService();
  await page.goto(`http://127.0.0.1:${servicePort}`);
  await expect(page.getByRole("navigation", { name: "工作流程" })).toBeVisible();
  const workflow = page.getByRole("navigation", { name: "工作流程" });
  await workflow.getByRole("button", { name: "資料集" }).click();
  await page.getByLabel("資料夾路徑").fill(sourceDir);
  await page.getByRole("button", { name: /開啟資料夾並開始標注/ }).click();
  await expect(page.getByRole("button", { name: /panel-a\.png/ })).toBeVisible();

  await workflow.getByRole("button", { name: "資料集" }).click();
  await page.getByRole("button", { name: "標籤管理" }).click();
  await page.getByLabel("框選標籤").fill("scratch\ndent\nstain");
  await page.getByRole("button", { name: /保存工作區設定/ }).click();
  await expect(page.getByText("工作區設定已保存")).toBeVisible();
  await workflow.getByRole("button", { name: "標注工作台" }).click();
  await page.getByRole("button", { name: /panel-a\.png/ }).click();

  const canvas = page.getByLabel("圖片與標注框");
  await expect(canvas).toBeVisible();
  const bounds = await canvas.boundingBox();
  expect(bounds).not.toBeNull();
  if (!bounds) throw new Error("Annotation canvas has no visible bounds");
  await page.mouse.move(bounds.x + bounds.width * 0.62, bounds.y + bounds.height * 0.12);
  await page.mouse.down();
  await page.mouse.move(bounds.x + bounds.width * 0.86, bounds.y + bounds.height * 0.40);
  await page.mouse.up();
  await expect(page.getByLabel("第 1 個框選類別")).toHaveValue("scratch");
  await page.getByRole("button", { name: /保存標注/ }).click();
  await expect(page.getByText("標注已保存")).toBeVisible();

  const saved = JSON.parse(await readFile(join(sourceDir, "panel-a.json"), "utf8")) as {
    shapes: Array<{ label: string; shape_type: string; points: number[][] }>;
  };
  expect(saved.shapes.map((shape) => shape.shape_type)).toEqual(["polygon", "polygon", "rectangle"]);
  expect(saved.shapes.slice(0, 2).map(({ label, points }) => ({ label, points }))).toEqual(polygons.map(({ label, points }) => ({ label, points })));
  expect(saved.shapes[2].label).toBe("scratch");
});

test("imports and edits an LV SHA-addressed handoff through React", async ({ page }) => {
  test.setTimeout(40_000);
  await stopLocalService();
  temporaryRoot = await mkdtemp(join(tmpdir(), "annotation-lv-handoff-e2e-"));
  temporaryRoots.push(temporaryRoot);
  appDataDir = join(temporaryRoot, "app data");
  const handoffDir = join(temporaryRoot, "lv_labeling_handoff", "lv_browser_handoff");
  sourceDir = join(handoffDir, "images");
  await mkdir(sourceDir, { recursive: true });

  const imageName = `${createHash("sha256").update(PNG_FIXTURE).digest("hex")}.png`;
  const secondImageBytes = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 64;
    canvas.height = 48;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Could not create the duplicate-review image fixture");
    context.fillStyle = "#255f9b";
    context.fillRect(0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/png").split(",")[1];
  }).then((value) => Buffer.from(value, "base64"));
  const secondImageName = `${createHash("sha256").update(secondImageBytes).digest("hex")}.png`;
  const imagePath = join(sourceDir, imageName);
  const secondImagePath = join(sourceDir, secondImageName);
  const sidecarPath = join(sourceDir, imageName.replace(/\.png$/i, ".json"));
  await writeFile(imagePath, PNG_FIXTURE);
  await writeFile(secondImagePath, secondImageBytes);
  const originalImageHash = createHash("sha256").update(await readFile(imagePath)).digest("hex");
  const seededAnnotation = {
    version: "0.3.3",
    flags: {},
    shapes: [{
      label: "old-class",
      points: [[4, 5], [30, 35]],
      group_id: null,
      shape_type: "rectangle",
      flags: {},
      score: 0.9,
    }],
    imagePath: imageName,
    imageData: null,
    imageHeight: 48,
    imageWidth: 64,
  };
  const seededSidecar = JSON.stringify(seededAnnotation, null, 2);
  await writeFile(sidecarPath, seededSidecar);
  await writeFile(join(handoffDir, "classes.txt"), "old-class\nnew-class\n");
  await writeFile(join(handoffDir, "_handoff.json"), JSON.stringify({
    handoff_id: "lv_browser_handoff",
    version: 1,
    source: "duplicate",
    task: "verify",
    instructions: "Review the pair; keep or drop decisions are human-only.",
    class_options: ["old-class", "new-class"],
    payload: {
      kind: "duplicate_pair_review",
      method: "phash",
      cross_split_only: true,
      pairs: [{
        left_sha256: imageName.replace(/\.png$/i, ""),
        right_sha256: secondImageName.replace(/\.png$/i, ""),
        left_filename: "panel-train.png",
        right_filename: "panel-test.png",
        left_split: "train",
        right_split: "test",
        distance: 2,
      }],
    },
    items: [{
      sha256: imageName.replace(/\.png$/i, ""),
      image: `images/${imageName}`,
      filename: "panel-a.png",
      original_label: "old-class",
      seed_sha: createHash("sha256").update(seededSidecar).digest("hex"),
    }, {
      sha256: secondImageName.replace(/\.png$/i, ""),
      image: `images/${secondImageName}`,
      filename: "panel-b.png",
      original_label: "old-class",
    }],
  }, null, 2));

  servicePort = await freeLoopbackPort();
  serviceProcess = await startLocalService();
  await page.goto(`http://127.0.0.1:${servicePort}`);
  const workflow = page.getByRole("navigation", { name: "工作流程" });
  await workflow.getByRole("button", { name: "資料集" }).click();
  await page.getByLabel("資料夾路徑").fill(sourceDir);
  await page.getByRole("button", { name: /開啟資料夾並開始標注/ }).click();
  await expect(page.getByRole("heading", { name: "標注工作台" })).toBeVisible();
  const pairContext = page.getByTestId("handoff-review-context");
  await expect(pairContext).toBeVisible();
  const pairRow = page.getByTestId("handoff-review-pair");
  await expect(pairRow).toContainText("panel-train.png");
  await expect(pairRow).toContainText("panel-test.png");
  await expect(pairRow).toContainText("Hamming 2");
  await page.getByTestId("handoff-pair-right").click();
  await expect(page.locator(".crumbs strong")).toHaveText(secondImageName);
  await page.getByTestId("handoff-pair-left").click();
  await expect(page.locator(".crumbs strong")).toHaveText(imageName);
  const imageButton = page.getByRole("button", { name: new RegExp(imageName.replace(".png", "\\.png")) });
  await expect(imageButton).toBeVisible();
  await imageButton.click();
  await expect(page.getByLabel("第 1 個框選類別")).toHaveValue("old-class");
  await expect(page.locator(".box-coordinates")).toHaveText("26 × 30");

  const canvas = page.getByLabel("圖片與標注框");
  await canvas.scrollIntoViewIfNeeded();
  const bounds = await canvas.boundingBox();
  if (!bounds) throw new Error("LV handoff annotation canvas has no visible bounds");
  await page.mouse.move(bounds.x + bounds.width * 0.27, bounds.y + bounds.height * 0.42);
  await page.mouse.down();
  await page.mouse.move(bounds.x + bounds.width * 0.31, bounds.y + bounds.height * 0.46);
  await page.mouse.up();
  await page.getByRole("button", { name: /保存標注/ }).click();
  await expect(page.getByText("已同步")).toBeVisible();

  const savedBeforeRestart = JSON.parse(await readFile(sidecarPath, "utf8")) as {
    shapes: Array<{ label: string; shape_type: string; points: number[][] }>;
  };
  expect(savedBeforeRestart.shapes).toHaveLength(1);
  expect(savedBeforeRestart.shapes[0].label).toBe("old-class");
  expect(savedBeforeRestart.shapes[0].shape_type).toBe("rectangle");
  expect(savedBeforeRestart.shapes[0].points[0][0]).toBeGreaterThan(4);
  expect(savedBeforeRestart.shapes[0].points[0][1]).toBeGreaterThan(5);
  expect(createHash("sha256").update(await readFile(imagePath)).digest("hex")).toBe(originalImageHash);

  await stopLocalService();
  serviceProcess = await startLocalService();
  await page.reload();
  await page.getByRole("button", { name: new RegExp(imageName.replace(".png", "\\.png")) }).click();
  await expect(page.getByLabel("第 1 個框選類別")).toHaveValue("old-class");
  const savedAfterRestart = JSON.parse(await readFile(sidecarPath, "utf8")) as {
    shapes: Array<{ points: number[][] }>;
  };
  expect(savedAfterRestart.shapes[0].points).toEqual(savedBeforeRestart.shapes[0].points);
});

test("opens a local dataset through the NativeApp same-origin folder bridge", async ({ page }) => {
  test.setTimeout(40_000);
  temporaryRoot = await mkdtemp(join(tmpdir(), "annotation-nativeapp-picker-e2e-"));
  temporaryRoots.push(temporaryRoot);
  appDataDir = join(temporaryRoot, "app data");
  sourceDir = join(temporaryRoot, "選取的資料集");
  await mkdir(sourceDir, { recursive: true });
  await writeFile(join(sourceDir, "nativeapp-image.png"), PNG_FIXTURE);
  servicePort = await freeLoopbackPort();
  serviceProcess = await startLocalService();
  const origin = `http://127.0.0.1:${servicePort}`;
  const apiRequests: string[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname.startsWith("/api/")) apiRequests.push(request.url());
  });
  await page.addInitScript((selectedPath: string) => {
    Object.defineProperty(window, "NATIVEAPP_LOCAL_API", { configurable: true, value: "" });
    Object.defineProperty(window, "cimHost", {
      configurable: true,
      value: { chooseFile: async () => ({ canceled: false, paths: [selectedPath] }) },
    });
  }, sourceDir);

  await page.goto(origin);
  const workflow = page.getByRole("navigation", { name: "工作流程" });
  await workflow.getByRole("button", { name: "資料集" }).click();
  await page.getByRole("button", { name: "選擇影像資料夾…" }).click();
  await expect(page.getByLabel("資料夾路徑")).toHaveValue(sourceDir);
  await page.getByRole("button", { name: /開啟資料夾並開始標注/ }).click();

  await expect(page.getByRole("heading", { name: "標注工作台" })).toBeVisible();
  await expect(page.getByRole("button", { name: /nativeapp-image\.png/ })).toBeVisible();
  expect(apiRequests.length).toBeGreaterThan(0);
  expect(apiRequests.every((url) => url.startsWith(`${origin}/api/`))).toBe(true);
  expect(new Set(apiRequests.map((url) => new URL(url).origin))).toEqual(new Set([origin]));
});

test("exports stratified 60/20/20 splits by classification through React", async ({ page }) => {
  test.setTimeout(60_000);
  await stopLocalService();
  temporaryRoot = await mkdtemp(join(tmpdir(), "annotation-stratified-export-e2e-"));
  temporaryRoots.push(temporaryRoot);
  appDataDir = join(temporaryRoot, "app data");
  sourceDir = join(temporaryRoot, "分類資料集");
  exportDir = join(temporaryRoot, "stratified exports");
  await mkdir(sourceDir, { recursive: true });
  for (const category of ["class-a", "class-b"]) {
    for (let index = 0; index < 12; index += 1) {
      await writeFile(join(sourceDir, `${category}-${String(index).padStart(2, "0")}.png`), PNG_FIXTURE);
    }
  }

  servicePort = await freeLoopbackPort();
  serviceProcess = await startLocalService();
  const origin = `http://127.0.0.1:${servicePort}`;
  await page.goto(origin);
  const workflow = page.getByRole("navigation", { name: "工作流程" });
  await workflow.getByRole("button", { name: /資料集/ }).click();
  await page.getByLabel("資料夾路徑").fill(sourceDir);
  await page.getByRole("button", { name: /開啟資料夾並開始標注/ }).click();
  await expect(page.getByRole("heading", { name: "標注工作台" })).toBeVisible();

  const seededItemCount = await page.evaluate(async () => {
    const sessionResponse = await fetch("/api/session");
    if (!sessionResponse.ok) throw new Error("Could not get the local API session token");
    const { token } = await sessionResponse.json();
    const headers = { "Content-Type": "application/json", "X-Annotation-Token": token };
    const manifestResponse = await fetch("/api/manifests", { headers });
    if (!manifestResponse.ok) throw new Error("Could not list local manifests");
    const { manifests } = await manifestResponse.json();
    const manifestId = manifests[0]?.manifest_id;
    if (!manifestId) throw new Error("The created local manifest was not found");
    const itemsResponse = await fetch(`/api/manifests/${encodeURIComponent(manifestId)}/items?view=workspace`, { headers });
    if (!itemsResponse.ok) throw new Error("Could not list local manifest items");
    const { items } = await itemsResponse.json();
    if (items.length !== 24) throw new Error(`Expected 24 local images, found ${items.length}`);
    for (const item of items) {
      const label = item.name.startsWith("class-a-") ? "class-a" : "class-b";
      const response = await fetch(
        `/api/manifests/${encodeURIComponent(manifestId)}/items/${encodeURIComponent(item.item_id)}/classification`,
        { method: "PUT", headers, body: JSON.stringify({ label }) },
      );
      if (!response.ok) throw new Error(`Could not classify ${item.name}`);
      const annotation = await fetch(
        `/api/manifests/${encodeURIComponent(manifestId)}/items/${encodeURIComponent(item.item_id)}/annotation`,
        { method: "PUT", headers, body: JSON.stringify({
          shapes: [{ label: "scratch", shape_type: "rectangle", points: [[2, 2], [10, 10]] }],
        }) },
      );
      if (!annotation.ok) throw new Error(`Could not annotate ${item.name}`);
    }
    return items.length;
  });
  expect(seededItemCount).toBe(24);

  await workflow.getByRole("button", { name: "審核" }).click();
  await page.getByLabel("我已完成必要抽查與異常處理").check();
  await workflow.getByRole("button", { name: "匯出" }).click();
  for (const format of ["YOLO txt", "Pascal VOC", "ImageFolder", "CSV"]) {
    await page.getByText(format, { exact: true }).click();
  }
  await page.getByText("啟用 Train / Val / Test 分割", { exact: true }).click();
  const splitInputs = page.locator(".split-fields input[type=number]");
  await splitInputs.nth(0).fill("60");
  await splitInputs.nth(1).fill("20");
  await splitInputs.nth(2).fill("20");
  await expect(page.getByLabel("依分類分層")).toBeChecked();
  await page.getByLabel("資料夾路徑").fill(exportDir);
  await page.getByRole("button", { name: /檢查並開始匯出/ }).click();
  await expect(page.getByRole("heading", { name: "匯出完成" })).toBeVisible();

  const splits = await Promise.all(["train", "val", "test"].map(async (splitName) => ({
    splitName,
    images: (JSON.parse(await readFile(join(exportDir, "coco_json", `${splitName}.json`), "utf8")) as {
      images: Array<{ file_name: string }>;
    }).images,
  })));
  expect(splits.map(({ splitName, images }) => [splitName, images.length])).toEqual([
    ["train", 14], ["val", 4], ["test", 6],
  ]);
  const classCounts = splits.map(({ images }) => [
    images.filter((image) => image.file_name.startsWith("class-a-")).length,
    images.filter((image) => image.file_name.startsWith("class-b-")).length,
  ]);
  expect(classCounts).toEqual([[7, 7], [2, 2], [3, 3]]);
  const expectedFilenames = Array.from({ length: 12 }, (_, index) => `class-a-${String(index).padStart(2, "0")}.png`)
    .concat(Array.from({ length: 12 }, (_, index) => `class-b-${String(index).padStart(2, "0")}.png`))
    .sort();
  const assertClassCounts = (names: string[], expected: [number, number]) => {
    expect(names.filter((name) => name.startsWith("class-a-")).length).toBe(expected[0]);
    expect(names.filter((name) => name.startsWith("class-b-")).length).toBe(expected[1]);
  };
  expect(splits.flatMap(({ images }) => images.map((image) => image.file_name)).sort()).toEqual(expectedFilenames);

  const yoloSplitNames = await Promise.all(["train", "val", "test"].map(async (splitName) =>
    readdir(join(exportDir, "yolo_txt", "images", splitName))));
  expect(yoloSplitNames.map((names) => names.length)).toEqual([14, 4, 6]);
  yoloSplitNames.forEach((names, index) => assertClassCounts(names, classCounts[index] as [number, number]));
  expect(yoloSplitNames.flat().sort()).toEqual(expectedFilenames);

  const vocSplitNames = await Promise.all(["train", "val", "test"].map(async (splitName) =>
    (await readFile(join(exportDir, "pascal_voc", "ImageSets", "Main", `${splitName}.txt`), "utf8"))
      .split(/\r?\n/).filter(Boolean).map((stem) => `${stem}.png`)));
  expect(vocSplitNames.map((names) => names.length)).toEqual([14, 4, 6]);
  vocSplitNames.forEach((names, index) => assertClassCounts(names, classCounts[index] as [number, number]));
  expect(vocSplitNames.flat().sort()).toEqual(expectedFilenames);

  const imagefolderSplitNames: string[][] = [];
  for (const [index, splitName] of ["train", "val", "test"].entries()) {
    const splitCounts = classCounts[index] as [number, number];
    const namesByClass = await Promise.all(["class-a", "class-b"].map((className) =>
      readdir(join(exportDir, "imagefolder", splitName, className))));
    for (const [classIndex, className] of ["class-a", "class-b"].entries()) {
      const names = namesByClass[classIndex];
      expect(names).toHaveLength(splitCounts[classIndex]);
      expect(names.every((name) => name.startsWith(`${className}-`))).toBe(true);
    }
    imagefolderSplitNames.push(namesByClass.flat());
  }
  expect(imagefolderSplitNames.flat().sort()).toEqual(expectedFilenames);

  const csvLines = (await readFile(join(exportDir, "csv", "annotations.csv"), "utf8"))
    .trim().split(/\r?\n/);
  const csvHeaders = csvLines[0].split(",");
  const csvRows = csvLines.slice(1).map((line) => line.split(","));
  const splitColumn = csvHeaders.indexOf("split");
  const classificationColumn = csvHeaders.indexOf("classification");
  const filePathColumn = csvHeaders.indexOf("file_path");
  expect(csvRows).toHaveLength(24);
  expect([splitColumn, classificationColumn, filePathColumn].every((column) => column >= 0)).toBe(true);
  const csvSplitNames = ["train", "val", "test"].map((splitName) => csvRows
    .filter((row) => row[splitColumn] === splitName)
    .map((row) => row[filePathColumn].split(/[\\/]/).pop() ?? ""));
  expect(csvSplitNames.map((names) => names.length)).toEqual([14, 4, 6]);
  csvSplitNames.forEach((names, index) => assertClassCounts(names, classCounts[index] as [number, number]));
  expect(csvSplitNames.flat().sort()).toEqual(expectedFilenames);
});

test("covers rectangle handles, symmetric resize, keyboard editing, zoom, pan, and viewport reflow", async ({ page }) => {
  test.setTimeout(60_000);
  temporaryRoot = await mkdtemp(join(tmpdir(), "annotation-canvas-interactions-e2e-"));
  temporaryRoots.push(temporaryRoot);
  appDataDir = join(temporaryRoot, "app data");
  sourceDir = join(temporaryRoot, "資料集");
  await mkdir(sourceDir, { recursive: true });
  await writeFile(join(sourceDir, "panel-a.png"), PNG_FIXTURE);
  servicePort = await freeLoopbackPort();
  serviceProcess = await startLocalService();

  await page.goto(`http://127.0.0.1:${servicePort}`);
  const workflow = page.getByRole("navigation", { name: "工作流程" });
  await workflow.getByRole("button", { name: /資料集/ }).click();
  await page.getByLabel("資料夾路徑").fill(sourceDir);
  await page.getByRole("button", { name: /開啟資料夾並開始標注/ }).click();
  await expect(page.getByRole("heading", { name: "標注工作台" })).toBeVisible();
  await page.getByRole("button", { name: /panel-a\.png/ }).click();

  const canvas = page.getByLabel("圖片與標注框");
  const frame = page.locator(".canvas-frame");
  const sidecarPath = join(sourceDir, "panel-a.json");
  await expect(canvas).toBeVisible();

  type PersistedBox = { left: number; top: number; right: number; bottom: number };
  async function readPersistedBox(): Promise<PersistedBox> {
    const sidecar = JSON.parse(await readFile(sidecarPath, "utf8")) as {
      shapes: Array<{ shape_type: string; points: number[][] }>;
    };
    const rectangle = sidecar.shapes.find((shape) => shape.shape_type === "rectangle");
    if (!rectangle || rectangle.points.length < 2) throw new Error("The saved rectangle is missing from the sidecar.");
    const [first, second] = rectangle.points;
    if (!first || !second) throw new Error("The saved rectangle has incomplete points.");
    return {
      left: Math.min(first[0] ?? 0, second[0] ?? 0),
      top: Math.min(first[1] ?? 0, second[1] ?? 0),
      right: Math.max(first[0] ?? 0, second[0] ?? 0),
      bottom: Math.max(first[1] ?? 0, second[1] ?? 0),
    };
  }

  async function screenPoint(x: number, y: number) {
    const bounds = await canvas.boundingBox();
    if (!bounds) throw new Error("The annotation canvas has no visible bounds.");
    const size = await canvas.evaluate((element: HTMLCanvasElement) => ({ width: element.width, height: element.height }));
    return { x: bounds.x + x / size.width * bounds.width, y: bounds.y + y / size.height * bounds.height };
  }

  async function dragImagePoint(x: number, y: number, dx: number, dy: number, symmetric = false) {
    const start = await screenPoint(x, y);
    const end = await screenPoint(x + dx, y + dy);
    if (symmetric) await page.keyboard.down("Alt");
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    await page.mouse.move(end.x, end.y, { steps: 4 });
    await page.mouse.up();
    if (symmetric) await page.keyboard.up("Alt");
  }

  async function saveAndReadBox(): Promise<PersistedBox> {
    await page.getByRole("button", { name: /保存標注/ }).click();
    await expect(page.locator(".save-state")).toHaveText("已同步");
    await expect(page.getByRole("button", { name: /重新掃描/ })).toBeEnabled();
    return readPersistedBox();
  }

  await dragImagePoint(12, 9, 34, 27);
  let current = await saveAndReadBox();
  const handleCases = [
    { name: "nw", dx: -2, dy: -2 },
    { name: "n", dx: 0, dy: -2 },
    { name: "ne", dx: 2, dy: -2 },
    { name: "e", dx: 2, dy: 0 },
    { name: "se", dx: 2, dy: 2 },
    { name: "s", dx: 0, dy: 2 },
    { name: "sw", dx: -2, dy: 2 },
    { name: "w", dx: -2, dy: 0 },
  ];
  for (const handle of handleCases) {
    const middleX = (current.left + current.right) / 2;
    const middleY = (current.top + current.bottom) / 2;
    const positions: Record<string, [number, number]> = {
      nw: [current.left, current.top], n: [middleX, current.top], ne: [current.right, current.top],
      e: [current.right, middleY], se: [current.right, current.bottom], s: [middleX, current.bottom],
      sw: [current.left, current.bottom], w: [current.left, middleY],
    };
    const [x, y] = positions[handle.name] ?? [middleX, middleY];
    await page.locator(".box-select").first().click();
    await dragImagePoint(x, y, handle.dx, handle.dy);
    const previous = current;
    current = await saveAndReadBox();
    if (handle.name.includes("w")) expect(current.left, `${handle.name} should move the left edge outward`).toBeLessThan(previous.left);
    if (handle.name.includes("e")) expect(current.right, `${handle.name} should move the right edge outward`).toBeGreaterThan(previous.right);
    if (handle.name.includes("n")) expect(current.top, `${handle.name} should move the top edge outward`).toBeLessThan(previous.top);
    if (handle.name.includes("s")) expect(current.bottom, `${handle.name} should move the bottom edge outward`).toBeGreaterThan(previous.bottom);
  }

  await page.locator(".box-select").first().click();
  const symmetricBefore = current;
  await dragImagePoint((current.left + current.right) / 2 + (current.right - current.left) / 2,
    (current.top + current.bottom) / 2 + (current.bottom - current.top) / 2, 2, 2, true);
  current = await saveAndReadBox();
  expect((current.left + current.right) / 2).toBeCloseTo((symmetricBefore.left + symmetricBefore.right) / 2, 1);
  expect((current.top + current.bottom) / 2).toBeCloseTo((symmetricBefore.top + symmetricBefore.bottom) / 2, 1);
  expect(current.right - current.left).toBeGreaterThan(symmetricBefore.right - symmetricBefore.left);
  expect(current.bottom - current.top).toBeGreaterThan(symmetricBefore.bottom - symmetricBefore.top);

  await canvas.focus();
  const beforeMove = current;
  await page.keyboard.press("ArrowRight");
  current = await saveAndReadBox();
  expect(current.left).toBeCloseTo(beforeMove.left + 1, 1);
  expect(current.right).toBeCloseTo(beforeMove.right + 1, 1);

  await canvas.focus();
  const beforeKeyboardResize = current;
  await page.keyboard.press("Alt+ArrowRight");
  await expect(page.getByRole("button", { name: /保存標注/ })).toBeEnabled();
  current = await saveAndReadBox();
  expect(current.left).toBeCloseTo(beforeKeyboardResize.left, 1);
  expect(current.right).toBeCloseTo(beforeKeyboardResize.right + 1, 1);

  const zoomControls = page.getByRole("group", { name: "影像縮放與平移" });
  const zoomLabel = zoomControls.locator('[aria-live="polite"]');
  await expect(zoomLabel).toHaveText("100%");
  await zoomControls.getByRole("button", { name: "放大影像" }).click();
  await expect(zoomLabel).toHaveText("110%");
  const frameBounds = await frame.boundingBox();
  if (!frameBounds) throw new Error("The annotation frame has no visible bounds.");
  await page.mouse.move(frameBounds.x + frameBounds.width / 2, frameBounds.y + frameBounds.height / 2);
  await page.mouse.wheel(0, -100);
  await expect(zoomLabel).toHaveText("110%");
  await page.keyboard.down("Control");
  await page.mouse.wheel(0, -100);
  await page.keyboard.up("Control");
  await expect(zoomLabel).toHaveText("121%");
  await canvas.focus();
  await page.keyboard.press("-");
  await expect(zoomLabel).toHaveText("109%");
  await page.keyboard.press("f");
  await expect(zoomLabel).toHaveText("100%");

  const zoomIn = zoomControls.getByRole("button", { name: "放大影像" });
  for (let index = 0; index < 40; index += 1) await zoomIn.click();
  await expect(zoomLabel).toHaveText("4000%");
  await page.setViewportSize({ width: 430, height: 900 });
  await expect.poll(async () => frame.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(true);

  await canvas.evaluate((element: HTMLCanvasElement) => element.focus({ preventScroll: true }));
  const beforePan = await frame.evaluate((element) => ({
    left: element.scrollLeft,
    max: Math.max(0, element.scrollWidth - element.clientWidth),
  }));
  expect(beforePan.max).toBeGreaterThan(0);
  const frameRect = await frame.boundingBox();
  const canvasRect = await canvas.boundingBox();
  if (!frameRect || !canvasRect) throw new Error("The zoomed canvas is not visible for panning.");
  const visibleLeft = Math.max(frameRect.x, canvasRect.x);
  const visibleRight = Math.min(frameRect.x + frameRect.width, canvasRect.x + canvasRect.width);
  const visibleTop = Math.max(frameRect.y, canvasRect.y);
  const visibleBottom = Math.min(frameRect.y + frameRect.height, canvasRect.y + canvasRect.height);
  if (visibleRight <= visibleLeft || visibleBottom <= visibleTop) throw new Error("The zoomed canvas has no visible pan area.");
  const panX = (visibleLeft + visibleRight) / 2;
  const panY = (visibleTop + visibleBottom) / 2;
  const panDelta = beforePan.left < beforePan.max / 2 ? -24 : 24;
  await canvas.focus();
  await page.keyboard.down("Space");
  await page.mouse.move(panX, panY);
  await page.mouse.down();
  await page.mouse.move(panX + panDelta, panY, { steps: 4 });
  await page.mouse.up();
  await page.keyboard.up("Space");
  const afterPan = await frame.evaluate((element) => ({
    left: element.scrollLeft,
    max: Math.max(0, element.scrollWidth - element.clientWidth),
  }));
  expect(Math.abs(afterPan.left - beforePan.left)).toBeGreaterThan(10);

  const ratioBeforeResize = afterPan.left / afterPan.max;
  const frameWidthBeforeResize = await frame.evaluate((element) => element.clientWidth);
  await page.setViewportSize({ width: 500, height: 900 });
  await expect.poll(async () => frame.evaluate((element) => element.clientWidth)).toBeGreaterThan(frameWidthBeforeResize);
  await expect.poll(async () => frame.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(true);
  await expect.poll(async () => frame.evaluate(
    (element, ratio) => Math.abs(element.scrollLeft / Math.max(1, element.scrollWidth - element.clientWidth) - ratio),
    ratioBeforeResize,
  ))
    .toBeLessThan(0.15);
  const afterViewportResize = await frame.evaluate((element) =>
    element.scrollLeft / Math.max(1, element.scrollWidth - element.clientWidth));
  expect(Math.abs(afterViewportResize - ratioBeforeResize)).toBeLessThan(0.15);
  expect(await readPersistedBox()).toEqual(current);
});

const longEdgeLabel = "inspection-right-edge-" + "long-label-".repeat(8);

function overlayBox(label: string, x: number, y: number, width: number, height: number, score?: number) {
  return { shape_type: "rectangle", label, points: [[x, y], [x + width, y + height]], score };
}

async function openOverlayImage(page: Page, width: number, height: number, shapes: ReturnType<typeof overlayBox>[]) {
  await stopLocalService();
  temporaryRoot = await mkdtemp(join(tmpdir(), "annotation-overlay-"));
  temporaryRoots.push(temporaryRoot);
  appDataDir = join(temporaryRoot, "app data");
  sourceDir = join(temporaryRoot, "images");
  await mkdir(sourceDir);
  const python = process.env.ANNOTATION_PYTHON ?? (process.platform === "win32" ? "py" : "python3");
  const args = !process.env.ANNOTATION_PYTHON && process.platform === "win32" ? ["-3.14"] : [];
  execFileSync(python, [...args, "-c", `
import sys
from PIL import Image, ImageDraw
image = Image.new("RGB", (int(sys.argv[2]), int(sys.argv[3])), "#31554f")
if image.size == (320, 240):
    draw = ImageDraw.Draw(image)
    for x in (54, 164):
        draw.ellipse((x, 80, x + 68, 148), fill="#d6b25b")
image.save(sys.argv[1])
`, join(sourceDir, "panel.png"), String(width), String(height)], { timeout: 15_000 });
  await writeFile(join(sourceDir, "panel.json"), JSON.stringify({
    imagePath: "panel.png", imageWidth: width, imageHeight: height, shapes,
  }));
  await openFirstItem(page);
  const frame = page.locator(".canvas-viewport");
  const canvas = frame.locator("canvas.annotation-canvas");
  await expect.poll(() => canvas.evaluate((node: HTMLCanvasElement) =>
    node.getContext("2d")!.getImageData(0, 0, 1, 1).data[3])).toBe(255);
  await expect(frame.locator(".canvas-outline-layer")).toHaveAttribute("viewBox", `0 0 ${width} ${height}`);
  await expect(frame.locator(".canvas-box")).toHaveCount(shapes.length);
  await frame.scrollIntoViewIfNeeded();
  return { canvas, frame };
}

async function zoomOverlay(page: Page, steps: number, expected: string) {
  await page.locator(".annotation-canvas").focus();
  for (let index = 0; index < steps; index++) await page.keyboard.press("=");
  await expect(page.locator(".zoom-controls [aria-live]")).toHaveText(expected);
  await page.evaluate(() => new Promise(requestAnimationFrame));
}

async function captureOverlay(frame: Locator, name: string) {
  const path = test.info().outputPath(name + ".png");
  const image = await frame.screenshot({ path, animations: "disabled", scale: "device" });
  const { width, height, dpr } = await frame.evaluate((node) => ({
    width: node.getBoundingClientRect().width, height: node.getBoundingClientRect().height, dpr: devicePixelRatio,
  }));
  // Check PNG dimensions in device pixels, allowing for outward clipping of fractional edges.
  expect(Math.abs(image.readUInt32BE(16) - width * dpr)).toBeLessThanOrEqual(2 * dpr);
  expect(Math.abs(image.readUInt32BE(20) - height * dpr)).toBeLessThanOrEqual(2 * dpr);
  await test.info().attach(name, { path, contentType: "image/png" });
}

async function recordOverlayMetrics(name: string, metrics: unknown) {
  const path = test.info().outputPath(name + ".json");
  await writeFile(path, JSON.stringify(metrics, null, 2) + "\n");
  await test.info().attach(name, { path, contentType: "application/json" });
}

for (const dpr of [1, 2]) {
  test.describe(`UI-03A at DPR ${dpr}`, () => {
    test.use({ deviceScaleFactor: dpr });
    test("aligns captions and outlines at fit, 214% and after pan, then restores original pixels", async ({ page }) => {
      const boxes = [
        overlayBox("defect", 50, 76, 76, 76, 0.20), overlayBox("defect", 160, 76, 76, 76, 0.55),
        overlayBox(longEdgeLabel, 293, 28, 24, 25),
      ];
      const { canvas, frame } = await openOverlayImage(page, 320, 240, boxes);
      expect(await page.evaluate(() => devicePixelRatio)).toBe(dpr);
      await expect(page.getByLabel("第 3 個框選類別")).toHaveAttribute("title", longEdgeLabel);
      const captions = frame.locator(".canvas-caption");
      await expect(captions).toHaveText(["defect 20%", "defect 55%", longEdgeLabel]);
      async function checkAlignment(stage: string) {
        const measurement = await canvas.evaluate((node: HTMLCanvasElement, shapes) => {
          const bounds = node.getBoundingClientRect();
          const layer = node.parentElement!;
          const labels = layer.querySelectorAll(".canvas-caption");
          const edges = layer.querySelectorAll(".canvas-box");
          const offsets = shapes.flatMap(({ points: [[x, y]] }, index) => {
            const left = bounds.left + x * bounds.width / node.width;
            const top = bounds.top + y * bounds.height / node.height;
            const rect = edges[index].getBoundingClientRect();
            const caption = labels[index].getBoundingClientRect();
            // The last caption shifts left to stay inside the image.
            return [rect.left - left, rect.top - top, caption.bottom - top, ...(index === 2 ? [] : [caption.left - left])];
          });
          const right = labels[2].getBoundingClientRect();
          const first = labels[0].getBoundingClientRect();
          return {
            bitmap: [node.width, node.height], displayedWidth: bounds.width,
            maxError: Math.max(...offsets.map(Math.abs)),
            fonts: Array.from(labels, (label) => getComputedStyle(label).fontSize),
            rightInside: right.right <= bounds.right + 1 && right.left >= bounds.left - 1,
            readable: labels[2].scrollWidth <= labels[2].clientWidth || getComputedStyle(labels[2]).textOverflow === "ellipsis",
            vector: getComputedStyle(edges[0]).vectorEffect,
            pointer: document.elementFromPoint(first.left + 4, first.top + 4) === node,
          };
        }, boxes);
        expect(measurement).toMatchObject({
          bitmap: [320, 240], fonts: ["11px", "11px", "11px"], rightInside: true, readable: true,
          vector: "non-scaling-stroke", pointer: true,
        });
        expect(measurement.maxError).toBeLessThanOrEqual(1);
        await captureOverlay(frame, `UI-03A-dpr${dpr}-${stage}`);
        return { stage, ...measurement };
      }
      const fit = await checkAlignment("fit");
      await zoomOverlay(page, 8, "214%");
      const zoom = await checkAlignment("zoom");
      expect(zoom.displayedWidth / fit.displayedWidth).toBeCloseTo(1.1 ** 8, 3);
      const before = await frame.evaluate((node) => [node.scrollLeft, node.scrollTop]);
      await frame.evaluate((node) => node.scrollTo(55, 100));
      await expect.poll(() => frame.evaluate((node) => [node.scrollLeft, node.scrollTop])).toEqual([55, 100]);
      expect(before).not.toEqual([55, 100]);
      const pan = await checkAlignment("pan");
      await recordOverlayMetrics(`UI-03A-dpr${dpr}`, [fit, zoom, pan]);

      const first = await frame.locator(".canvas-box").first().boundingBox();
      if (!first) throw new Error("Missing first overlay rectangle");
      await page.mouse.click(first.x + 10, first.y + 10);
      await expect(page.getByRole("button", { name: "選取第 1 個框選" })).toHaveAttribute("aria-pressed", "true");
      await page.getByText("輔助", { exact: true }).click();
      await page.getByRole("button", { name: "原圖", exact: true }).click();
      await expect(canvas).toHaveAccessibleName("原始影像");
      await expect(frame.locator(".canvas-outline-layer, .canvas-caption-layer")).toHaveCount(0);
      expect(await canvas.evaluate((node: HTMLCanvasElement) =>
        Array.from(node.getContext("2d")!.getImageData(50, 76, 1, 1).data))).toEqual([49, 85, 79, 255]);
      await page.getByRole("button", { name: "標注結果", exact: true }).click();
      await expect(frame.locator(".canvas-box")).toHaveCount(3);
      await expect(captions).toHaveText(["defect 20%", "defect 55%", longEdgeLabel]);
    });
  });
}

test("UI-03B reveals incoming captions while panning 250 boxes at nearly 10x, respecting hidden classes", async ({ page }) => {
  const boxes = Array.from({ length: 250 }, (_, index) => {
    const label = index === 0 ? "start" : index === 249 ? "finish" : index === 1 || index === 248 ? "hidden" : "defect";
    return overlayBox(label, 6 + index % 25 * 40, 16 + Math.floor(index / 25) * 60, 28, 29);
  });
  const { frame } = await openOverlayImage(page, 1000, 600, boxes);
  const captions = frame.locator(".canvas-caption-layer");
  const start = captions.getByText("start", { exact: true });
  const finish = captions.getByText("finish", { exact: true });
  const hidden = captions.getByText("hidden", { exact: true });
  await expect(hidden).toHaveCount(2);
  await page.locator(".canvas-class-visibility summary").click();
  const visibility = page.getByLabel("顯示「hidden」", { exact: true });
  await visibility.uncheck();
  await expect(frame.locator(".canvas-box")).toHaveCount(248);
  await zoomOverlay(page, 24, "985%");
  await frame.evaluate((node) => node.scrollTo(0, 0));
  await expect(start).toBeInViewport();
  await expect(finish).toHaveCount(0);
  await expect(hidden).toHaveCount(0);
  await captureOverlay(frame, "UI-03B-250-start");
  await frame.evaluate((node) => node.scrollTo(node.scrollWidth, node.scrollHeight));
  await expect(finish).toBeInViewport();
  await expect(start).toHaveCount(0);
  await expect(hidden).toHaveCount(0);
  await expect(frame.locator(".canvas-box")).toHaveCount(248);
  await captureOverlay(frame, "UI-03B-250-finish");
  // The second hidden box is in this viewport. Revealing it distinguishes hiding from culling.
  await visibility.check();
  await expect(hidden).toHaveCount(1);
  await expect(hidden).toBeInViewport();
  await expect(frame.locator(".canvas-box")).toHaveCount(250);
});

test("UI-03B keeps the 8K bitmap at native resolution through maximum zoom", async ({ page }) => {
  test.setTimeout(60_000);
  const width = 7680, height = 4320;
  const { canvas, frame } = await openOverlayImage(page, width, height, [
    overlayBox("center", 3790, 2130, 100, 60),
  ]);
  const sample = () => frame.evaluate((node) => {
    const buffers = Array.from(node.querySelectorAll("canvas"), (bitmap) => [bitmap.width, bitmap.height]);
    const image = node.querySelector(".annotation-canvas")!.getBoundingClientRect();
    const outline = node.querySelector(".canvas-outline-layer")!.getBoundingClientRect();
    const viewport = node.getBoundingClientRect();
    const offset = [image.x + image.width / 2 - viewport.x - viewport.width / 2,
      image.y + image.height / 2 - viewport.y - viewport.height / 2];
    return { buffers, image: [image.width, image.height], outline: [outline.width, outline.height], offset };
  });
  const fit = await sample();
  await canvas.focus();
  let maxPixels = 0;
  // Check every increment and one extra beyond the cap, not just the final frame.
  for (let step = 0; step < 40; step++) {
    await page.keyboard.press("=");
    const { buffers } = await sample();
    expect(buffers).toEqual([[width, height]]);
    maxPixels = Math.max(maxPixels, ...buffers.map(([w, h]) => w * h));
  }
  await expect(page.locator(".zoom-controls [aria-live]")).toHaveText("4000%");
  await page.evaluate(() => new Promise(requestAnimationFrame));
  const maximum = await sample();
  await recordOverlayMetrics("UI-03B-8K", { fit, maximum, maxPixels });
  expect(fit.buffers).toEqual([[width, height]]);
  expect(maximum.outline).toEqual(maximum.image);
  for (const axis of [0, 1]) expect(maximum.image[axis] / fit.image[axis]).toBeCloseTo(40, 2);
  for (const offset of maximum.offset) expect(Math.abs(offset)).toBeLessThanOrEqual(1);
  await expect(frame.locator(".canvas-box")).toBeInViewport();
  await expect(frame.locator(".canvas-caption")).toBeInViewport();
  await captureOverlay(frame, "UI-03B-8K-max");
});

async function openNavigationImages(page: Page) {
  await stopLocalService();
  temporaryRoot = await mkdtemp(join(tmpdir(), "annotation-navigation-images-"));
  temporaryRoots.push(temporaryRoot);
  appDataDir = join(temporaryRoot, "app data");
  sourceDir = join(temporaryRoot, "images");
  await mkdir(sourceDir);
  const python = process.env.ANNOTATION_PYTHON ?? (process.platform === "win32" ? "py" : "python3");
  const args = !process.env.ANNOTATION_PYTHON && process.platform === "win32" ? ["-3.14"] : [];
  execFileSync(python, [...args, "-c", `
import os, sys
from PIL import Image
for n in range(1, 5):
    Image.new("RGB", (64, 48), (n * 40, 30, 20)).save(os.path.join(sys.argv[1], str(n) + ".png"))
`, sourceDir], { timeout: 15_000 });
  for (const [index, score] of [0.4, 0.45, 0.8, 0.55].entries()) {
    await writeFile(join(sourceDir, `${index + 1}.json`), JSON.stringify({
      imagePath: `${index + 1}.png`, imageWidth: 64, imageHeight: 48,
      shapes: [{ label: "defect", shape_type: "rectangle", points: [[10, 10], [28, 28]], score }],
    }));
  }
  return openFirstItem(page);
}

async function expectNavigationImage(page: Page, name: string, red: number) {
  await expect(page.locator(".image-header .crumbs strong")).toHaveText(name);
  await expect.poll(() => page.locator("canvas.annotation-canvas").evaluate((node: HTMLCanvasElement) =>
    node.getContext("2d")!.getImageData(0, 0, 1, 1).data[0])).toBe(red);
}

test("UI-04A reuses decoded neighbours only after version verification and rejects replaced files", async ({ page }) => {
  const images: string[] = [];
  page.on("request", (request) => { if (request.url().endsWith("/image")) images.push(request.url()); });
  // Wait for the actual decode, independent of network and machine speed.
  await page.addInitScript(() => {
    const alive = new Set<string>();
    const decode = HTMLImageElement.prototype.decode;
    HTMLImageElement.prototype.decode = async function () {
      await decode.call(this);
      if (this.naturalWidth !== 64) return;
      alive.add(this.src);
      document.documentElement.dataset.decoded = String(alive.size);
    };
    const revoke = URL.revokeObjectURL;
    URL.revokeObjectURL = (url) => {
      revoke(url);
      alive.delete(url);
      document.documentElement.dataset.decoded = String(alive.size);
    };
  });
  const { url } = await openNavigationImages(page);
  await expectNavigationImage(page, "1.png", 40);
  await expect(page.locator("html")).toHaveAttribute("data-decoded", "2");
  expect(images).toHaveLength(2);
  const second = waitForItemDetail(page);
  await page.keyboard.press("n");
  const secondUrl = (await second).url();
  await expectNavigationImage(page, "2.png", 80);
  await expect(page.locator("html")).toHaveAttribute("data-decoded", "3");
  expect(images.filter((image) => image === secondUrl + "/image")).toHaveLength(1);
  await cp(join(sourceDir, "4.png"), join(sourceDir, "1.png"));
  await page.keyboard.press("p");
  await expectNavigationImage(page, "1.png", 160);
  expect(images.filter((image) => image === url + "/image")).toHaveLength(3);
  await page.getByPlaceholder(/搜尋檔名/).fill("1.png");
  await expect(page.locator("html")).toHaveAttribute("data-decoded", "1");
  await cp(join(sourceDir, "3.png"), join(sourceDir, "1.png"));
  await page.getByRole("button", { name: /重新掃描/ }).click();
  await expectNavigationImage(page, "1.png", 120);
  await expect(page.locator("html")).toHaveAttribute("data-decoded", "1");
});

test("UI-04A ignores the first delayed detail after N N P, filtering and switching sources", async ({ page }) => {
  await openNavigationImages(page);
  await expectNavigationImage(page, "1.png", 40);
  let release!: () => void;
  const hold = new Promise<void>((resolve) => { release = resolve; });
  let started!: () => void;
  const intercepted = new Promise<void>((resolve) => { started = resolve; });
  let finished!: () => void;
  const delivered = new Promise<void>((resolve) => { finished = resolve; });
  await page.route(/\/api\/manifests\/[^/]+\/items\/[^/]+$/, async (route) => {
    const response = await route.fetch();
    started();
    await hold;
    await route.fulfill({ response });
    finished();
  }, { times: 1 });
  try {
    await page.keyboard.press("n");
    await intercepted;
    await expect(page.locator("canvas.annotation-canvas")).toHaveCount(0);
    const third = waitForItemDetail(page);
    await page.keyboard.press("n");
    expect((await (await third).json()).item.name).toBe("3.png");
    await page.keyboard.press("p");
    await expectNavigationImage(page, "2.png", 80);
    await page.getByPlaceholder(/搜尋檔名/).fill("4.png");
    await expect(page.getByText("篩選之外")).toBeVisible();
    const other = join(temporaryRoot, "other");
    await mkdir(other);
    await cp(join(sourceDir, "4.png"), join(other, "2.png"));
    await page.getByRole("navigation", { name: "工作流程" }).getByRole("button", { name: "資料集", exact: true }).click();
    await page.getByLabel("資料夾路徑").fill(other);
    await page.getByRole("button", { name: /開啟資料夾並開始標注/ }).click();
    await expectNavigationImage(page, "2.png", 160);
  } finally {
    release();
  }
  await delivered;
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await expectNavigationImage(page, "2.png", 160);
  await expect(page.locator(".image-meta")).toContainText("0 個圖形");
  await expect(page.locator(".canvas-box")).toHaveCount(0);
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("UI-04A retries corrupt prefetch on manual open and recovers a failed foreground decode", async ({ page }) => {
  let reads = 0;
  let original!: Buffer;
  const corrupt = Buffer.from("broken png");
  const prefetched = page.waitForResponse((response) => response.url().endsWith("/image") &&
    response.headers()["content-length"] === String(corrupt.length));
  await page.route("**/image", async (route) => {
    ++reads;
    if (reads === 2) {
      const file = join(sourceDir, "2.png");
      original = await readFile(file);
      await writeFile(file, corrupt);
      const response = await route.fetch();
      expect(await response.body()).toEqual(corrupt);
      return route.fulfill({ response });
    }
    await route.continue();
  });
  await openNavigationImages(page);
  await expectNavigationImage(page, "1.png", 40);
  expect(await (await prefetched).finished()).toBeNull();
  await expect(page.getByRole("alert")).toHaveCount(0);
  await page.locator(".item-row").filter({ hasText: "2.png" }).click();
  await expect(page.getByRole("button", { name: "重新載入影像" })).toBeVisible();
  expect(reads).toBe(3);
  await expect(page.locator("canvas.annotation-canvas")).toHaveCount(0);
  await writeFile(join(sourceDir, "2.png"), original);
  await page.getByRole("button", { name: "重新載入影像" }).click();
  await expectNavigationImage(page, "2.png", 80);
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("UI-04B keeps the outside image until saved, jumps to the first match and never escapes an empty queue", async ({ page }) => {
  await openNavigationImages(page);
  await expectNavigationImage(page, "1.png", 40);
  await page.getByRole("button", { name: "篩選與排序" }).click();
  await page.getByRole("combobox", { name: "物件模型分數" }).selectOption("range");
  await page.getByLabel("區間下限").fill("45");
  await page.getByLabel("區間上限").fill("55");
  await page.getByRole("button", { name: "套用區間" }).click();
  await expect(page.getByText("2 張符合條件")).toBeVisible();
  await expect(page.getByText("篩選之外")).toBeVisible();
  await expectNavigationImage(page, "1.png", 40);
  const jump = page.getByRole("button", { name: "前往首張符合影像" });
  await expect(jump).toBeVisible();
  await page.getByRole("button", { name: /新增置中框/ }).click();
  await page.route("**/annotation", (route) => route.fulfill({ status: 503, json: { error: "模擬保存失敗" } }), { times: 1 });
  await jump.click();
  await expect(page.getByRole("alert")).toContainText("模擬保存失敗");
  await expectNavigationImage(page, "1.png", 40);
  await expect(page.getByText("尚未儲存")).toBeVisible();
  const saved = waitForAnnotationWrite(page);
  await jump.click();
  expect((await saved).ok()).toBeTruthy();
  await expectNavigationImage(page, "2.png", 80);
  await expect(page.locator(".image-navigator")).toContainText("1 / 2");
  await page.keyboard.press("n");
  await expectNavigationImage(page, "4.png", 160);
  await page.getByPlaceholder(/搜尋檔名/).fill("no-image");
  await expect(page.locator(".item-row")).toHaveCount(0);
  await expect(jump).toHaveCount(0);
  await expect(page.getByRole("button", { name: "下一張影像" })).toBeDisabled();
  await expect(page.getByRole("button", { name: "上一張影像" })).toBeDisabled();
  await page.locator("canvas.annotation-canvas").focus();
  for (const key of ["n", "p", "j", "k", "Shift+n"]) await page.keyboard.press(key);
  await expectNavigationImage(page, "4.png", 160);
});

test("saves before dataset or stage changes, and keeps a draft when saving fails", async ({ page }) => {
  test.setTimeout(60_000);
  await stopLocalService();
  temporaryRoot = await mkdtemp(join(tmpdir(), "annotation-navigation-e2e-"));
  temporaryRoots.push(temporaryRoot);
  appDataDir = join(temporaryRoot, "app data");
  const sources = [join(temporaryRoot, "first source"), join(temporaryRoot, "second source")];
  await Promise.all(sources.map((folder) => mkdir(folder)));
  await writeFile(join(sources[0], "first-image.png"), PNG_FIXTURE);
  await writeFile(join(sources[1], "second-image.png"), PNG_FIXTURE);
  servicePort = await freeLoopbackPort();
  serviceProcess = await startLocalService();

  const failedDetails: string[] = [];
  page.on("response", (response) => {
    if (response.status() === 404 && /\/api\/manifests\/.*\/items\//.test(response.url())) failedDetails.push(response.url());
  });
  await page.goto(`http://127.0.0.1:${servicePort}`);
  const workflow = page.getByRole("navigation", { name: "工作流程" });
  const dataset = page.getByLabel("目前資料集");
  for (const [index, name] of ["first source", "second source"].entries()) {
    await workflow.getByRole("button", { name: /資料集/ }).click();
    await page.getByLabel("資料夾路徑").fill(sources[index]);
    await page.getByRole("button", { name: /開啟資料夾並開始標注/ }).click();
    await expect(dataset.locator("option:checked")).toContainText(name);
  }

  async function drawBox(offset = 0) {
    const canvas = page.getByLabel("圖片與標注框");
    await expect(canvas).toBeVisible();
    const bounds = await canvas.boundingBox();
    if (!bounds) throw new Error("Could not locate the image canvas.");
    await page.mouse.move(bounds.x + (0.15 + offset) * bounds.width, bounds.y + 0.18 * bounds.height);
    await page.mouse.down();
    await page.mouse.move(bounds.x + Math.min(0.9, 0.55 + offset) * bounds.width, bounds.y + 0.63 * bounds.height);
    await page.mouse.up();
    await expect(page.getByText("尚未儲存")).toBeVisible();
  }

  await drawBox();
  const unloadWasBlocked = () => page.evaluate(() => !window.dispatchEvent(new Event("beforeunload", { cancelable: true })));
  expect(await unloadWasBlocked()).toBe(true);

  let failSave = true;
  await page.route("**/annotation", async (route) => {
    if (failSave && route.request().method() === "PUT") {
      await route.fulfill({ status: 503, json: { error: "模擬保存失敗" } });
    } else {
      await route.continue();
    }
  });
  await dataset.selectOption({ label: "first source · 1 張" });
  await expect(page.getByText("切換資料集前無法保存：模擬保存失敗")).toBeVisible();
  await expect(dataset.locator("option:checked")).toContainText("second source");
  await expect(page.getByLabel("第 1 個框選類別")).toBeVisible();
  await expect(page.getByText("尚未儲存")).toBeVisible();

  await workflow.getByRole("button", { name: /審核/ }).click();
  await expect(page.getByText("切換工作階段前無法保存：模擬保存失敗")).toBeVisible();
  await expect(page.getByRole("heading", { name: "標注工作台" })).toBeVisible();
  expect(await unloadWasBlocked()).toBe(true);

  failSave = false;
  await dataset.selectOption({ label: "first source · 1 張" });
  await expect(page.locator(".image-header")).toContainText("first-image.png");
  expect(JSON.parse(await readFile(join(sources[1], "second-image.json"), "utf8")).shapes).toHaveLength(1);
  expect(await unloadWasBlocked()).toBe(false);

  await dataset.selectOption({ label: "second source · 1 張" });
  await expect(page.locator(".image-header")).toContainText("second-image.png");
  await expect(page.getByLabel("第 1 個框選類別")).toBeVisible();
  await drawBox(0.5);
  await workflow.getByRole("button", { name: /審核/ }).click();
  await expect(page.getByRole("heading", { name: "審核佇列" })).toBeVisible();
  expect(JSON.parse(await readFile(join(sources[1], "second-image.json"), "utf8")).shapes).toHaveLength(2);
  expect(await unloadWasBlocked()).toBe(false);
  expect(failedDetails).toEqual([]);
});

test("next and previous stay in annotation and review filters across list pages", async ({ page }) => {
  test.setTimeout(60_000);
  await stopLocalService();
  temporaryRoot = await mkdtemp(join(tmpdir(), "annotation-filtered-queue-e2e-"));
  temporaryRoots.push(temporaryRoot);
  appDataDir = join(temporaryRoot, "app data");
  sourceDir = join(temporaryRoot, "source");
  await mkdir(sourceDir);
  await Promise.all(Array.from({ length: 23 }, (_, i) =>
    writeFile(join(sourceDir, `part-${String(i + 1).padStart(2, "0")}.png`), PNG_FIXTURE),
  ));
  await writeFile(join(sourceDir, "part-02.json"), JSON.stringify({
    imagePath: "part-02.png", shapes: [{ label: "scratch", shape_type: "rectangle", points: [[5, 5], [25, 25]] }],
  }));
  servicePort = await freeLoopbackPort();
  serviceProcess = await startLocalService();
  await page.goto(`http://127.0.0.1:${servicePort}`);
  const workflow = page.getByRole("navigation", { name: "工作流程" });
  await workflow.getByRole("button", { name: /資料集/ }).click();
  await page.getByLabel("資料夾路徑").fill(sourceDir);
  await page.getByRole("button", { name: /開啟資料夾並開始標注/ }).click();
  const row = (file: string) => page.getByRole("button", { name: new RegExp(`${file}\\.png`) });
  await expect(page.getByLabel("圖片與標注框")).toBeVisible();
  await workflow.getByRole("button", { name: "資料集", exact: true }).click();
  await page.getByRole("button", { name: "標籤管理", exact: true }).click();
  await page.getByLabel("框選標籤").fill("scratch\ndent");
  await page.getByRole("button", { name: /保存工作區設定/ }).click();
  await expect(page.getByText("工作區設定已保存", { exact: true })).toBeVisible();
  await workflow.getByRole("button", { name: "標注工作台", exact: true }).click();
  const imageHeader = page.locator(".image-header");
  const next = page.getByRole("button", { name: "下一張影像", exact: true });
  const previous = page.getByRole("button", { name: "上一張影像", exact: true });
  await row("part-01").click();
  await expect(imageHeader).toContainText("part-01.png");
  await page.getByLabel("目前類別").selectOption("dent");
  await page.getByRole("button", { name: "篩選與排序" }).click();
  const statusFilter = page.getByLabel("影像篩選", { exact: true });
  await statusFilter.selectOption("pending");
  await expect(row("part-02")).toHaveCount(0);
  await next.click();
  await expect(imageHeader).toContainText("part-03.png");
  await expect(page.getByLabel("目前類別")).toHaveValue("dent");
  await page.getByLabel("圖片與標注框").focus();
  await page.keyboard.press("p");
  await expect(imageHeader).toContainText("part-01.png");
  await expect(page.getByLabel("圖片與標注框")).toBeFocused();
  await expect(previous).toBeDisabled();

  await row("part-21").click();
  await expect(imageHeader).toContainText("part-21.png");
  await next.click();
  await expect(imageHeader).toContainText("part-22.png");
  await expect(row("part-22")).toBeVisible();
  await expect(page.getByRole("group", { name: "切換影像" })).toContainText("21 / 22");

  const search = page.getByLabel(/搜尋影像名稱/);
  await page.keyboard.press("Control+k");
  await expect(search).toBeFocused();
  await search.fill("does-not-exist");
  await page.getByLabel("分類篩選").selectOption("unclassified");
  const scoreFilter = page.getByRole("combobox", { name: "物件模型分數" });
  await scoreFilter.selectOption("threshold");
  await expect(scoreFilter).toHaveValue("threshold");
  await page.getByRole("button", { name: "清除全部篩選" }).click();
  await expect(search).toHaveValue("");
  await expect(statusFilter).toHaveValue("all");
  await expect(page.getByLabel("分類篩選")).toHaveValue("all");
  await expect(scoreFilter).toHaveValue("all");
  await expect(page.locator(".pagination")).toContainText("1 / 2");

  await workflow.getByRole("button", { name: /審核/ }).click();
  await page.getByRole("button", { name: "逐張審核" }).click();
  await expect(page.locator(".pagination")).toContainText("2 / 2");
  await page.getByRole("button", { name: "上一頁", exact: true }).click();
  await row("part-02").click();
  await page.getByRole("button", { name: /核准標注/ }).click();
  await expect(page.getByRole("button", { name: "重設為待審" })).toBeVisible();
  await statusFilter.selectOption("review-pending");
  await expect(row("part-02")).toHaveCount(0);
  await next.click();
  await expect(imageHeader).toContainText("part-03.png");
  await previous.click();
  await expect(imageHeader).toContainText("part-01.png");
});

test("rapid review follows a large filtered queue and protects notes when a decision fails", async ({ page }) => {
  test.setTimeout(60_000);
  await stopLocalService();
  temporaryRoot = await mkdtemp(join(tmpdir(), "annotation-review-queue-e2e-"));
  temporaryRoots.push(temporaryRoot);
  appDataDir = join(temporaryRoot, "app data");
  sourceDir = join(temporaryRoot, "large review set");
  await mkdir(sourceDir);
  const reviewFile = (number: string) => join(sourceDir, `part-${number}.png.review.json`);
  await Promise.all(Array.from({ length: 25 }, (_, i) =>
    writeFile(join(sourceDir, `part-${String(i + 1).padStart(2, "0")}.png`), PNG_FIXTURE),
  ));
  const previousApproval = JSON.stringify({ status: "approved", comment: "核准紀錄", reviewer: "previous" });
  const previousRejection = JSON.stringify({ status: "rejected", comment: "退回紀錄", reviewer: "previous" });
  await writeFile(reviewFile("02"), previousApproval);
  await writeFile(reviewFile("04"), previousRejection);
  servicePort = await freeLoopbackPort();
  serviceProcess = await startLocalService();
  await page.goto(`http://127.0.0.1:${servicePort}`);
  const workflow = page.getByRole("navigation", { name: "工作流程" });
  await workflow.getByRole("button", { name: "資料集" }).click();
  await page.getByLabel("資料夾路徑").fill(sourceDir);
  await page.getByRole("button", { name: /開啟資料夾並開始標注/ }).click();
  await expect(page.getByRole("heading", { name: "標注工作台" })).toBeVisible();
  await workflow.getByRole("button", { name: "審核" }).click();
  await page.getByRole("button", { name: "逐張審核" }).click();

  const progress = page.getByRole("region", { name: "資料集審核進度" });
  const activeImage = page.locator(".image-header");
  const note = page.getByLabel("審核備註");
  const pending = progress.getByRole("button", { name: /待審查/ });
  await expect(progress.getByRole("status")).toHaveText("已審 2 / 25 張");
  await pending.click();
  await expect(pending).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByLabel("影像篩選", { exact: true })).toHaveValue("review-pending");
  await expect(page.locator('.item-row[aria-current="true"]')).toContainText("待審查");
  await expect(activeImage).toContainText("part-01.png");
  await note.fill("補看第三個框");
  await note.focus();
  await page.keyboard.press("Shift+R");
  await expect(note).toHaveValue(/補看第三個框R$/);
  await expect(readFile(reviewFile("01"))).rejects.toMatchObject({ code: "ENOENT" });
  await page.getByRole("button", { name: /下一張/ }).click();
  await expect(activeImage).toContainText("part-03.png");
  await page.getByRole("button", { name: /上一張/ }).click();
  await expect(note).toHaveValue("補看第三個框R");
  await expect(page.getByText(/備註尚未提交/)).toBeVisible();
  const unloadWasBlocked = () => page.evaluate(() => !window.dispatchEvent(new Event("beforeunload", { cancelable: true })));
  expect(await unloadWasBlocked()).toBe(true);

  const auto = page.getByRole("checkbox", { name: "保存後自動開啟下一張" });
  await auto.check();
  let failReview = true;
  await page.route("**/review", async (route) => {
    if (failReview && route.request().method() === "PUT") {
      await route.fulfill({ status: 503, json: { error: "模擬審核失敗" } });
    } else {
      await route.continue();
    }
  });
  const reject = page.getByRole("button", { name: "退回修正" });
  await reject.click();
  await expect(page.getByRole("alert")).toContainText("審核未保存：模擬審核失敗");
  await expect(activeImage).toContainText("part-01.png");
  await expect(note).toHaveValue("補看第三個框R");
  await expect(progress.getByRole("status")).toHaveText("已審 2 / 25 張");

  failReview = false;
  await page.getByRole("heading", { name: "審核決策" }).click();
  await page.keyboard.press("Shift+R");
  await expect(activeImage).toContainText("part-03.png");
  await expect(progress.getByRole("status")).toHaveText("已審 3 / 25 張");
  expect(JSON.parse(await readFile(reviewFile("01"), "utf8"))).toMatchObject({ status: "rejected", comment: "補看第三個框R" });
  expect(await unloadWasBlocked()).toBe(false);
  await page.getByRole("button", { name: "回到上次審核" }).click();
  await expect(activeImage).toContainText("part-01.png");
  await expect(note).toHaveValue("補看第三個框R");
  page.once("dialog", (dialog) => dialog.accept());
  await page.getByRole("button", { name: "重設為待審" }).click();
  await expect(progress.getByRole("status")).toHaveText("已審 2 / 25 張");
  await expect(readFile(reviewFile("01"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });

  await pending.click();
  await expect(page.getByLabel("影像篩選", { exact: true })).toHaveValue("all");
  const row20 = page.getByRole("button", { name: /part-20\.png/ });
  await row20.click();
  await expect(activeImage).toContainText("part-20.png");
  const approve = page.getByRole("button", { name: "核准標注" });
  await expect(approve).toBeEnabled();
  await page.getByRole("heading", { name: "審核決策" }).click();
  await page.keyboard.press("Shift+A");
  await expect(activeImage).toContainText("part-21.png");
  await expect(page.locator(".pagination")).toContainText("2 / 2");
  await expect(page.locator('.item-row[aria-current="true"]')).toContainText("part-21.png");

  await progress.getByRole("button", { name: /已退回/ }).click();
  await expect(activeImage).toContainText("part-04.png");
  await expect(note).toHaveValue("退回紀錄");
  expect(await readFile(reviewFile("02"), "utf8")).toBe(previousApproval);
  expect(await readFile(reviewFile("04"), "utf8")).toBe(previousRejection);
  await progress.getByRole("button", { name: /已退回/ }).click();
  await page.getByRole("button", { name: /part-01\.png/ }).click();
  await approve.click();
  await expect(activeImage).toContainText("part-03.png");
  for (const width of [1440, 820, 390, 320]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    await expect(progress.getByRole("button", { name: /待審查/ })).toBeVisible();
    await expect(auto).toBeVisible();
    if (width <= 390) {
      const reviewTop = (await page.locator(".review-card").boundingBox())!.y;
      const canvasTop = (await page.locator(".canvas-panel").boundingBox())!.y;
      const listTop = (await page.locator(".item-sidebar").boundingBox())!.y;
      expect(reviewTop).toBeGreaterThan(canvasTop);
      expect(reviewTop).toBeLessThan(listTop);
    }
  }
  await page.reload();
  await workflow.getByRole("button", { name: "審核" }).click();
  await page.getByRole("button", { name: "逐張審核" }).click();
  await expect(auto).toBeChecked();
  await expect(progress.getByRole("status")).toHaveText("已審 4 / 25 張");
});

test("keeps an analysis slice through preview, review, restart, and exact CSV export", async ({ page }) => {
  test.setTimeout(60_000);
  await stopLocalService();
  temporaryRoot = await mkdtemp(join(tmpdir(), "annotation-analysis-e2e-"));
  temporaryRoots.push(temporaryRoot);
  appDataDir = join(temporaryRoot, "app data");
  sourceDir = join(temporaryRoot, "analysis source");
  const otherSource = join(temporaryRoot, "other source");
  await Promise.all([
    mkdir(join(sourceDir, "line A"), { recursive: true }),
    mkdir(join(sourceDir, "line B"), { recursive: true }),
    mkdir(otherSource),
  ]);

  const fixtures = [
    { folder: "line A", image: "a-mixed", label: "scratch", scores: [0.92, 0.13] },
    { folder: "line A", image: "b-low", label: "scratch", scores: [0.29] },
    { folder: "line A", image: "c-high", label: "scratch", scores: [0.93] },
    { folder: "line A", image: "d-manual", label: "scratch", scores: [null] },
    { folder: "line B", image: "e-other", label: "dent", scores: [0.1] },
    { folder: "line A", image: "f-negative", label: "", scores: [] },
    { folder: "line A", image: "g-reviewed", label: "scratch", scores: [0.2] },
  ];
  await Promise.all(fixtures.map(async ({ folder, image, label, scores }) => {
    const stem = join(sourceDir, folder, image);
    await writeFile(`${stem}.png`, PNG_FIXTURE);
    if (scores.length) await writeFile(`${stem}.json`, JSON.stringify({
      version: "2.4.0", flags: {}, imagePath: `${image}.png`, imageWidth: 64, imageHeight: 48, imageData: null,
      shapes: scores.map((score, index) => ({
        label, score, shape_type: "rectangle", points: [[4 + index * 12, 4], [14 + index * 12, 18]],
      })),
    }));
  }));
  await writeFile(join(sourceDir, "line A", "g-reviewed.png.review.json"), JSON.stringify({ status: "approved" }));
  await writeFile(join(otherSource, "unrelated.png"), PNG_FIXTURE);

  servicePort = await freeLoopbackPort();
  serviceProcess = await startLocalService();
  await page.goto(`http://127.0.0.1:${servicePort}`);
  const workflow = page.getByRole("navigation", { name: "工作流程" });
  const dataset = page.getByLabel("目前資料集");

  async function importFolder(path: string, name: string) {
    await workflow.getByRole("button", { name: "資料集", exact: true }).click();
    await page.getByLabel("資料夾路徑").fill(path);
    const workspace = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/workspace" && response.ok());
    await page.getByRole("button", { name: /開啟資料夾並開始標注/ }).click();
    await expect(dataset.locator("option:checked")).toContainText(name);
    return (await workspace).json() as Promise<{ items: Array<{ item_id: string; name: string }> }>;
  }

  await importFolder(otherSource, "other source");
  const { items } = await importFolder(sourceDir, "analysis source");
  await workflow.getByRole("button", { name: "審核", exact: true }).click();
  await page.getByRole("button", { name: "逐張審核" }).click();
  const queue = page.getByLabel("影像清單", { exact: true });
  await queue.getByRole("button", { name: /f-negative\.png/ }).click();
  await page.getByRole("button", { name: "確認為負樣本" }).click();
  await expect(page.getByText("已審核為負樣本", { exact: true })).toBeVisible();

  await workflow.getByRole("button", { name: "分析", exact: true }).click();
  const analysis = page.getByRole("region", { name: "資料分析" });
  const samples = analysis.getByRole("table", { name: "影像樣本" });
  await expect(samples.getByRole("row")).toHaveCount(8);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => window.scrollTo(0, 0));
  await expect(analysis.getByRole("button", { name: "審核這批影像" })).toBeVisible();
  await expect(samples.getByRole("button", { name: /預覽影像/ }).first()).toBeInViewport();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  await analysis.getByRole("button", { name: "看分布" }).click();
  await expect(analysis.getByRole("heading", { name: "資料分布", exact: true })).toBeFocused();
  const classes = analysis.getByRole("region", { name: "標籤分布" });
  const classSearch = classes.getByRole("searchbox", { name: "搜尋標籤分布" });
  await classSearch.fill("DENT");
  await expect(samples.getByRole("row")).toHaveCount(8);
  await classes.getByRole("button", { name: "dent 1 張影像" }).click();
  await expect(analysis.getByRole("heading", { name: "影像樣本" })).toBeFocused();
  await expect(samples.getByRole("row")).toHaveCount(2);
  await expect(samples.getByRole("row", { name: /e-other\.png/ })).toBeInViewport();
  await analysis.getByRole("button", { name: /移除標籤篩選.*dent/ }).click();
  await classSearch.clear();
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(samples.getByRole("row", { name: /f-negative\.png/ })).toContainText("已確認負樣本");
  await expect(analysis.getByRole("button", { name: "scratch 5 張影像" })).toBeVisible();
  const countUnit = analysis.getByRole("group", { name: "標籤統計單位" });
  await countUnit.getByRole("button", { name: "物件數", exact: true }).click();
  await analysis.getByRole("button", { name: "scratch 6 個物件" }).click();
  await analysis.getByRole("button", { name: "0–<50% 3 張影像" }).click();
  const reviewStatus = analysis.getByRole("combobox", { name: /審核狀態/ });
  await analysis.getByRole("combobox", { name: /來源資料夾/ }).selectOption({ label: "line A" });
  await reviewStatus.selectOption({ label: "待審核" });
  const triage = analysis.getByRole("region", { name: "快速篩選" }).getByRole("button", { name: /待審低信心/ });
  await expect(triage).toHaveAccessibleName("待審低信心 2 張影像");
  await triage.click();
  await page.getByRole("heading", { name: "資料分析" }).click();
  await page.keyboard.press("/");
  const search = analysis.getByRole("searchbox", { name: "搜尋影像" });
  await expect(search).toBeFocused();
  await search.fill("line B");
  await expect(samples.getByText("沒有符合篩選條件的影像。")).toBeVisible();
  await search.fill("LINE A/");

  const mixedRow = samples.getByRole("row", { name: /a-mixed\.png/ });
  await expect(samples.getByRole("row")).toHaveCount(3);
  await expect(mixedRow).toContainText("13%");
  await expect(samples.getByRole("row", { name: /b-low\.png/ })).toBeVisible();

  const mixedButton = mixedRow.getByRole("button", { name: "預覽影像 line A/a-mixed.png" });
  const preview = page.getByRole("dialog", { name: /a-mixed\.png|b-low\.png/ });
  await mixedButton.click();
  await expect(preview.getByRole("heading", { name: "a-mixed.png" })).toBeVisible();
  await expect(preview.getByLabel("圖片與標注框")).toBeVisible();
  await expect(preview.getByRole("list", { name: "物件及信心度" })).toContainText("13%");
  const overlay = preview.getByRole("checkbox", { name: "顯示標注" });
  await expect(overlay).toBeChecked();
  await overlay.uncheck();
  await expect(preview.getByLabel("原始影像")).toBeVisible();
  await page.keyboard.press("ArrowRight");
  await expect(preview.getByRole("heading", { name: "b-low.png" })).toBeVisible();
  await expect(overlay).not.toBeChecked();
  await expect(preview.getByLabel("原始影像")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(preview).toHaveCount(0);
  await expect(search).toHaveValue("LINE A/");
  await expect(triage).toHaveAttribute("aria-pressed", "true");
  await expect(samples.getByRole("row")).toHaveCount(3);

  await mixedButton.click();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(preview.getByRole("button", { name: "開啟標注工作台" })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  await preview.getByRole("button", { name: "關閉預覽" }).click();
  await page.setViewportSize({ width: 1440, height: 900 });

  const sliceName = "夜班低信心";
  const sliceLibrary = page.getByRole("dialog", { name: "分析切片" });
  const openSlices = analysis.getByRole("button", { name: "儲存與載入切片" });
  const loadSlice = sliceLibrary.getByRole("button", { name: `載入切片 ${sliceName}` });
  await openSlices.click();
  await sliceLibrary.getByLabel("切片名稱").fill(sliceName);
  await sliceLibrary.getByRole("button", { name: "儲存目前 2 張" }).click();
  await expect(sliceLibrary.getByRole("status")).toContainText(`已儲存「${sliceName}」`);
  await sliceLibrary.getByRole("button", { name: "關閉", exact: true }).click();

  await analysis.getByRole("button", { name: "標注所選影像" }).click();
  const scope = page.getByLabel("目前分析切片");
  const imageRows = queue.getByRole("button", { name: /\.png.*個圖形/ });
  await expect(scope).toContainText("2 張");
  await expect(imageRows).toHaveCount(2);
  await page.getByRole("button", { name: "篩選與排序" }).click();
  await page.getByLabel("物件模型分數", {exact:true}).selectOption("threshold");
  await expect(page.getByLabel("分數門檻")).toHaveValue("50");
  await expect(imageRows).toHaveCount(2);
  const activeImage = queue.locator('[aria-current="true"]');
  await expect(activeImage).toContainText("a-mixed.png");
  await workflow.getByRole("button", { name: "審核", exact: true }).click();
  await expect(activeImage).toContainText("a-mixed.png");
  await page.getByLabel("保存後自動開啟下一張").uncheck();
  await page.getByRole("button", { name: "核准標注" }).click();
  await expect(activeImage).toContainText("已核准");

  await scope.getByRole("button", { name: "回到分析" }).click();
  await expect(analysis.getByText("2 張影像 · 已保留原批次")).toBeVisible();
  await expect(samples.getByRole("row")).toHaveCount(3);
  await expect(mixedButton).toHaveAttribute("aria-current", "true");
  await expect(mixedRow).toContainText("已核准");
  await expect(reviewStatus).toHaveValue("pending");

  await dataset.selectOption({ label: "other source · 1 張" });
  await expect(samples.getByRole("row", { name: /unrelated\.png/ })).toBeVisible();
  await expect(samples.getByRole("row")).toHaveCount(2);
  await expect(reviewStatus).toHaveValue("all");
  await expect(search).toHaveValue("");
  await expect(analysis.getByText(/已保留原批次/)).toHaveCount(0);
  await openSlices.click();
  await expect(sliceLibrary.getByText("目前沒有已儲存的切片。")).toBeVisible();
  await sliceLibrary.getByRole("button", { name: "關閉", exact: true }).click();
  await dataset.selectOption({ label: "analysis source · 7 張" });
  await expect(samples.getByRole("row")).toHaveCount(8);

  const originalPort = servicePort;
  await stopLocalService();
  do {
    servicePort = await freeLoopbackPort();
  } while (originalPort === servicePort);
  serviceProcess = await startLocalService();
  await page.goto(`http://127.0.0.1:${servicePort}`);
  await workflow.getByRole("button", { name: "分析", exact: true }).click();
  await expect(samples.getByRole("row")).toHaveCount(8);
  await openSlices.click();
  await loadSlice.click();
  await expect(sliceLibrary).not.toBeVisible();
  await expect(samples.getByRole("row")).toHaveCount(3);
  await expect(mixedButton).toHaveAttribute("aria-current", "true");
  await expect(mixedRow).toContainText("已核准");
  await expect(reviewStatus).toHaveValue("pending");
  await expect(search).toHaveValue("LINE A/");
  await expect(triage).toHaveAttribute("aria-pressed", "true");

  const downloadPromise = page.waitForEvent("download");
  await analysis.getByRole("button", { name: "匯出分析 CSV" }).click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toBe(`${sliceName}-analysis.csv`);
  const csv = await readFile(await download.path(), "utf8");
  const [header, ...rows] = csv.trimEnd().split("\r\n");
  expect(header).toContain("image_id,relative_path,labels");
  expect(rows.map((row) => row.split(",", 2)).sort()).toEqual(
    ["a-mixed.png", "b-low.png"].map((name) => [
      items.find((item) => item.name === name)?.item_id, `line A/${name}`,
    ]).sort(),
  );
  expect(rows).toEqual(expect.arrayContaining([expect.stringMatching(/,2,0\.13,scored,annotated,approved,false$/)]));
  expect(csv).not.toContain(sourceDir);

  await openSlices.click();
  await sliceLibrary.getByRole("button", { name: `刪除切片 ${sliceName}` }).click();
  await sliceLibrary.getByRole("button", { name: "確認刪除" }).click();
  await expect(sliceLibrary.getByRole("status")).toContainText(`已刪除「${sliceName}」`);
  await sliceLibrary.getByRole("button", { name: "關閉", exact: true }).click();
  await openSlices.click();
  await expect(sliceLibrary.getByText("目前沒有已儲存的切片。")).toBeVisible();
});

test("opens an imported legacy image manifest with its classification and review", async ({ page, request }) => {
  await stopLocalService();
  temporaryRoot = await mkdtemp(join(tmpdir(), "annotation-legacy-manifest-e2e-"));
  temporaryRoots.push(temporaryRoot);
  const legacyData = join(temporaryRoot, "old workspace");
  const images = join(temporaryRoot, "old images");
  await mkdir(images);
  await writeFile(join(images, "legacy-part.png"), PNG_FIXTURE);
  const executable = process.env.ANNOTATION_PYTHON ?? (process.platform === "win32" ? "py" : "python3");
  const pythonVersionArgs = !process.env.ANNOTATION_PYTHON && process.platform === "win32" ? ["-3.14"] : [];
  const seed = spawn(executable, [...pythonVersionArgs, "-c", `
from pathlib import Path
import sys
from annotation_web.service import AnnotationService
service = AnnotationService(Path(sys.argv[1]))
manifest = service.create_dataset({"folder_path": sys.argv[2], "manifest_name": "Legacy inspection"})["manifest_id"]
item = service.workspace(manifest)["items"][0]["item_id"]
service.save_annotation(manifest, item, {"shapes": [{"label": "scratch", "shape_type": "rectangle", "points": [[5, 5], [15, 15]]}]})
service.save_classification(manifest, item, "NG")
service.review(manifest, item, "rejected", "舊版審核備註")
`, legacyData, images], { cwd: REPO_ROOT, env: { ...process.env, APP_DATA_DIR: legacyData }, stdio: "ignore" });
  const [seedResult] = await once(seed, "exit");
  expect(seedResult).toBe(0);
  const legacyDatabase = join(legacyData, "db", "annotation-standalone-v1.sqlite");
  const originalDatabase = await readFile(legacyDatabase);
  const originalSidecar = await readFile(join(images, "legacy-part.json"));

  appDataDir = join(temporaryRoot, "new workspace");
  servicePort = await freeLoopbackPort();
  serviceProcess = await startLocalService();
  const origin = `http://127.0.0.1:${servicePort}`;
  const session = await request.get(`${origin}/api/session`);
  await expect(session).toBeOK();
  const { token } = await session.json();
  const headers = { "X-Annotation-Token": token };
  const source = { database_path: legacyDatabase, image_root: images };
  const preview = await request.post(`${origin}/api/legacy/manifests/preview`, { headers, data: source });
  await expect(preview).toBeOK();
  const { revision, manifests } = await preview.json();
  expect(manifests).toMatchObject([{
    name: "Legacy inspection", importable_items: 1, classification_count: 1, review_count: 1,
  }]);
  const imported = await request.post(`${origin}/api/legacy/manifests/import`, {
    headers, data: { ...source, revision, manifest_ids: [manifests[0].manifest_id] },
  });
  await expect(imported).toBeOK();
  expect(await imported.json()).toMatchObject({ imported: [{ name: "Legacy inspection" }], already_imported: [] });

  await page.goto(origin);
  const nav = page.getByRole("navigation", { name: "工作流程" });
  await nav.getByRole("button", { name: "資料集", exact: true }).click();
  await expect(page.getByRole("navigation", { name: "資料集工具" }).getByRole("button"))
    .toHaveText(["資料來源", "統一標注佇列", "標籤管理"]);
  await nav.getByRole("button", { name: "標注工作台", exact: true }).click();
  await expect(page.getByLabel("分類結果")).toHaveValue("NG");
  await expect(page.getByLabel("第 1 個框選類別")).toHaveValue("scratch");
  await nav.getByRole("button", { name: "審核", exact: true }).click();
  await page.getByRole("button", { name: "詳細檢視 legacy-part.png", exact: true }).click();
  await expect(page.getByRole("dialog").getByLabel("審核備註")).toHaveValue("舊版審核備註");
  expect(await readFile(legacyDatabase)).toEqual(originalDatabase);
  expect(await readFile(join(images, "legacy-part.json"))).toEqual(originalSidecar);
});

test("opens an imported legacy 009 work copy from the asset queue", async ({ page, request }) => {
  await stopLocalService();
  temporaryRoot = await mkdtemp(join(tmpdir(), "annotation-legacy-queue-e2e-"));
  temporaryRoots.push(temporaryRoot);
  const images = join(temporaryRoot, "source");
  const project = join(temporaryRoot, "project");
  await mkdir(images);
  await mkdir(join(project, "frames"), { recursive: true });
  await writeFile(join(images, "original.png"), PNG_FIXTURE);
  await writeFile(join(project, "frames", "frame_000000.jpg"), PNG_FIXTURE);
  const database = join(temporaryRoot, "annotation.sqlite");
  const executable = process.env.ANNOTATION_PYTHON ?? (process.platform === "win32" ? "py" : "python3");
  const pythonVersionArgs = !process.env.ANNOTATION_PYTHON && process.platform === "win32" ? ["-3.14"] : [];
  const seed = spawn(executable, [...pythonVersionArgs, "-c", `
import json, sqlite3, sys
with sqlite3.connect(sys.argv[1]) as db:
    db.executescript('''
CREATE TABLE video_assets (id INTEGER PRIMARY KEY, file_path TEXT, asset_type TEXT, file_hash TEXT, fps REAL, total_frames INTEGER, display_name TEXT);
CREATE TABLE annotation_sessions (id INTEGER PRIMARY KEY, asset_id INTEGER, status TEXT, xany_project_dir TEXT, last_summary TEXT, last_updated TEXT, synced_at TEXT);
CREATE TABLE frame_annotations (session_id INTEGER, frame_idx INTEGER, annotation_json TEXT, confidence_avg REAL, source TEXT, created_at TEXT, updated_at TEXT);
''')
    db.execute("INSERT INTO video_assets VALUES (1, ?, 'image_dir', NULL, NULL, 1, 'Legacy 009 inspection')", (sys.argv[2],))
    db.execute("INSERT INTO annotation_sessions VALUES (3, 1, '已同步', ?, '{}', NULL, '2026-11-03')", (sys.argv[3],))
    annotation = {"flags": {"classification": "NG"}, "shapes": [{"label": "dent", "shape_type": "rectangle", "points": [[3, 5], [18, 22]]}]}
    db.execute("INSERT INTO frame_annotations VALUES (3, 0, ?, 0.75, 'manual', NULL, NULL)", (json.dumps(annotation),))
`, database, images, project], { cwd: REPO_ROOT, stdio: "ignore" });
  const [seedResult] = await once(seed, "exit");
  expect(seedResult).toBe(0);
  const originalDatabase = await readFile(database);

  appDataDir = join(temporaryRoot, "new workspace");
  servicePort = await freeLoopbackPort();
  serviceProcess = await startLocalService();
  const origin = `http://127.0.0.1:${servicePort}`;
  const session = await request.get(`${origin}/api/session`);
  await expect(session).toBeOK();
  const { token } = await session.json();
  const headers = { "X-Annotation-Token": token };
  const source = { database_path: database, source_root: images };
  const preview = await request.post(`${origin}/api/legacy/assets/preview`, { headers, data: source });
  await expect(preview).toBeOK();
  const { revision, sessions } = await preview.json();
  expect(sessions).toMatchObject([{ session_id: 3, status: "已同步", frame_count: 1 }]);
  const imported = await request.post(`${origin}/api/legacy/assets/import`, {
    headers, data: { ...source, revision, session_ids: [3] },
  });
  await expect(imported).toBeOK();
  expect(await imported.json()).toMatchObject({
    imported: [{ session_id: 3, name: "Legacy 009 inspection" }], already_imported: [], errors: [],
  });

  await page.goto(origin);
  await page.getByRole("navigation", { name: "工作流程" }).getByRole("button", { name: "資料集", exact: true }).click();
  await page.getByRole("button", { name: "統一標注佇列" }).click();
  await expect(page.getByText("舊版同步 2026-11-03", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "開啟 Legacy 009 inspection", exact: true }).click();
  await expect(page.getByLabel("分類結果")).toHaveValue("NG");
  await expect(page.getByLabel("第 1 個框選類別")).toHaveValue("dent");
  expect(await readFile(database)).toEqual(originalDatabase);
  expect(await readdir(images)).toEqual(["original.png"]);
  expect(await readFile(join(images, "original.png"))).toEqual(PNG_FIXTURE);
});

test.afterAll(async () => {
  await stopLocalService();
  for (const root of temporaryRoots) await rm(root, { recursive: true, force: true });
  if (serviceLogs) process.stderr.write(serviceLogs);
});

test("MSK-01A MSK-03A paints, erases, saves and reopens exact LabelMe mask pixels and checks export", async ({ page }) => {
  await stopLocalService();
  temporaryRoot = await mkdtemp(join(tmpdir(), "annotation-mask-"));
  temporaryRoots.push(temporaryRoot);
  appDataDir = join(temporaryRoot, "app data");
  sourceDir = join(temporaryRoot, "images");
  await mkdir(sourceDir);
  const image = join(sourceDir, "ring.png");
  const sidecar = join(sourceDir, "ring.json");
  const python = process.env.ANNOTATION_PYTHON ?? "python3";
  execFileSync(python, ["-c", "from PIL import Image; import sys; Image.new('RGB',(12,10),'navy').save(sys.argv[1])", image]);
  const hash = async () => createHash("sha256").update(await readFile(image)).digest("hex");
  const before = await hash();
  // LabelMe 7.11.1 _image_codec.img_arr_to_b64, a uint8 0/1 raster.
  const legacy = "iVBORw0KGgoAAAANSUhEUgAAAAUAAAAECAAAAABjWKqcAAAAGklEQVR4nGNkZGD4z8DE8J+BgYGJgZEBChgBJGoCB2w3nsIAAAAASUVORK5CYII=";
  const ring = { label: "defect", shape_type: "mask", points: [[7, 6], [11, 9]], mask: legacy, group_id: 7, flags: {} };
  const other = { ...ring, points: [[0, 0], [4, 3]], group_id: 8 };
  const box = { label: "part", shape_type: "rectangle", points: [[0, 5], [4, 9]], flags: {} };
  await writeFile(sidecar, JSON.stringify({ version: "7.11.1", imagePath: "ring.png", imageData: null,
    imageWidth: 12, imageHeight: 10, flags: {}, shapes: [other, box, ring] }));
  const { url } = await openFirstItem(page);
  const canvas = page.locator(".annotation-canvas");
  await expect(page.locator("image.canvas-mask")).toHaveCount(2);
  const select = page.getByRole("button", { name: "選取第 3 個遮罩" });
  await select.click();
  const menu = page.locator(".mask-controls");
  await menu.locator("summary").click();
  await menu.getByLabel("遮罩筆徑").press("Home");
  const atHole = async () => {
    const bounds = (await canvas.boundingBox())!;
    await page.mouse.click(bounds.x + bounds.width * 8.5 / 12, bounds.y + bounds.height * 7.5 / 10);
  };
  await menu.getByRole("button", { name: "筆刷" }).click();
  await atHole();
  await expect(page.getByText("尚未儲存", { exact: true })).toBeVisible();
  const save = async () => {
    const response = page.waitForResponse(r => r.request().method() === "PUT" && r.url() === url + "/annotation");
    await page.getByRole("button", { name: "保存標注", exact: true }).click();
    expect((await response).ok()).toBe(true);
    await expect(page.getByText("已同步", { exact: true })).toBeVisible();
    return JSON.parse(await readFile(sidecar, "utf8"));
  };
  const readPixels = () => JSON.parse(execFileSync(python, ["-c", `
import sys, json, io, base64
from PIL import Image
s = json.load(open(sys.argv[1]))["shapes"][2]
im = Image.open(io.BytesIO(base64.b64decode(s["mask"],validate=True)))
assert im.mode == "L" and im.size == (5,4) and set(im.tobytes()) == {0,255}
print(json.dumps([[x+7,y+6] for y in range(4) for x in range(5) if im.getpixel((x,y))]))
`, sidecar], { encoding: "utf8" }));
  await save();
  expect(readPixels()).toHaveLength(10);
  await menu.locator("summary").click();
  await menu.getByRole("button", { name: "橡皮擦" }).click();
  await atHole();
  const saved = await save();
  expect(saved.shapes).toEqual([other, box, { ...ring, mask: expect.any(String) }]);
  const expected = [[7,6],[8,6],[9,6],[7,7],[9,7],[7,8],[8,8],[9,8],[11,9]];
  expect(readPixels()).toEqual(expected);
  const bytes = await readFile(sidecar);
  await stopLocalService();
  serviceProcess = await startLocalService();
  const restored = waitForItemDetail(page);
  await page.reload();
  expect((await (await restored).json()).annotation.shapes).toEqual(saved.shapes);
  await expect(page.locator("image.canvas-mask")).toHaveCount(2);
  expect(readPixels()).toEqual(expected);
  if (process.env.ANNOTATION_LABELME_PYTHON) {
    const points = execFileSync(process.env.ANNOTATION_LABELME_PYTHON, ["-I", "-B", "-c", `
import sys,json
from importlib.metadata import version
from labelme import _label_file
assert version("labelme") == "7.11.1"
s = _label_file.read_label_file(filename=sys.argv[1]).shapes[2]
y,x = s["mask"].nonzero()
print(json.dumps(list(zip((x+7).tolist(),(y+6).tolist()))))
`, sidecar], { encoding: "utf8" });
    expect(JSON.parse(points)).toEqual(expected);
  }
  await page.getByRole("navigation", { name: "工作流程" }).getByRole("button", { name: /匯出/ }).click();
  await expect(page.getByText(/ring.png.*COCO JSON/)).toBeVisible();
  await expect(page.getByRole("button", { name: /檢查並開始匯出/ })).toBeDisabled();
  expect(await hash()).toBe(before);
  expect(await readFile(sidecar)).toEqual(bytes);
});

test("REV-01B REV-04A REV-04B verifies a negative, restarts, detects another editor's exclusion and exports the revised cohort", async ({ page, context }) => {
  test.setTimeout(60_000);
  await stopLocalService();
  temporaryRoot = await mkdtemp(join(tmpdir(), "annotation-work-state-"));
  temporaryRoots.push(temporaryRoot);
  appDataDir = join(temporaryRoot, "state");
  sourceDir = join(temporaryRoot, "images");
  const destination = join(temporaryRoot, "release");
  await mkdir(sourceDir);
  for (const name of ["a", "b"]) await writeFile(join(sourceDir, name + ".png"), PNG_FIXTURE);
  await writeFile(join(sourceDir, "b.json"), JSON.stringify({ shapes: [
    { shape_type: "rectangle", label: "part", points: [[1, 1], [15, 15]] },
  ] }));
  await openFirstItem(page);
  const panel = page.getByRole("group", { name: "工作狀態" });
  await panel.getByRole("button", { name: "確認正常" }).click();
  await expect(panel).toContainText("已確認正常");
  await panel.getByRole("button", { name: "核驗" }).click();
  await expect(panel).toContainText("已驗證");
  await stopLocalService();
  serviceProcess = await startLocalService();
  await page.reload();
  await expect(panel).toContainText("已驗證");
  expect(JSON.parse(await readFile(join(sourceDir, "a.png.review.json"), "utf8"))).toMatchObject({
    status: "approved", work_intent: "verify", negative_sample_revision: expect.any(String),
  });
  const origin = page.url();
  const openExport = () => page.getByRole("navigation", { name: "工作流程" }).getByRole("button", { name: /匯出/ }).click();
  const attest = async () => {
    await page.getByRole("button", { name: "前往審核" }).click();
    await page.getByLabel("我已完成必要抽查與異常處理").check();
    await openExport();
  };
  await openExport();
  await attest();
  await page.getByLabel("匯出規則").selectOption("streamlit");
  await expect(page.getByText(/相容模式可能包含未完成/)).toBeVisible();
  await page.getByLabel("匯出規則").selectOption("qualified");
  const count = page.locator(".preflight-metric").filter({ hasText: "符合所選格式" }).locator("strong");
  await expect(count).toHaveText("2");
  await page.getByLabel("資料夾路徑").fill(destination);
  const other = await context.newPage();
  await other.goto(origin);
  await other.locator(".item-row").filter({ hasText: "b.png" }).click();
  const second = other.getByRole("group", { name: "工作狀態" });
  await expect(second).toContainText("已標註");
  await second.getByText("更多判定").click();
  await second.getByLabel("判定原因").fill("失焦無法判讀");
  await second.getByRole("button", { name: "排除影像" }).click();
  await expect(second.getByText("失焦無法判讀")).toBeVisible();
  await other.close();
  const start = page.getByRole("button", { name: /檢查並開始匯出/ });
  const response = page.waitForResponse(r => r.request().method() === "POST" && r.url().endsWith("/exports"));
  await start.click();
  expect((await (await response).json()).mode).toBe("scope_changed");
  await expect(stat(destination)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(count).toHaveText("1");
  await expect(page.getByLabel("允許部分匯出")).not.toBeChecked();
  await attest();
  await expect(count).toHaveText("1");
  await page.getByText("查看排除原因").click();
  await expect(page.locator(".export-exclusions")).toContainText("b.png · 失焦無法判讀");
  await page.getByLabel("允許部分匯出").check();
  await start.click();
  await expect(page.getByRole("heading", { name: "匯出完成" })).toBeVisible();
  const data = JSON.parse(await readFile(join(destination, "coco_json", "all.json"), "utf8"));
  expect(data.images.map((row: { file_name: string }) => row.file_name)).toEqual(["a.png"]);
  expect(data.annotations).toEqual([]);
});

test("SAM-02B SAM-03A keeps the valid preview on rejection and reopens only the second same-label mask", async ({ page }) => {
  test.setTimeout(120_000);
  await stopLocalService();
  temporaryRoot = await mkdtemp(join(tmpdir(), "annotation-sam-"));
  temporaryRoots.push(temporaryRoot);
  appDataDir = join(temporaryRoot, "state");
  sourceDir = join(temporaryRoot, "images");
  await mkdir(sourceDir);
  const image = join(sourceDir, "circles.png");
  const sidecar = join(sourceDir, "circles.json");
  const python = process.env.ANNOTATION_PYTHON ?? "python3";
  const synthetic = execFileSync(python, ["-c", `
import sys, io, base64
from PIL import Image, ImageDraw
image = Image.new("RGB", (320,240), "#324f49")
for x in [42,157]:
    ImageDraw.Draw(image).ellipse((x,65,x+88,153), fill="#dcb655")
image.save(sys.argv[1])
mask = Image.new("L",(89,89))
ImageDraw.Draw(mask).ellipse((0,0,88,88), fill=255)
f = io.BytesIO()
mask.save(f, format="PNG")
print(base64.b64encode(f.getvalue()).decode())
`, image], { encoding: "utf8" }).trim();
  const shapes = [151,36].map((x, i) => ({ label: "defect", group_id: i + 1, shape_type: "rectangle",
    flags: {}, custom: { index: i }, points: [[x,60],[x+99,160]] }));
  const original = JSON.stringify({ version: "7.11.1", imagePath: "circles.png", imageData: null, imageWidth: 320,
    imageHeight: 240, flags: {}, shapes });
  await writeFile(sidecar, original);
  const hash = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
  const imageHash = hash(await readFile(image));
  const firstHash = hash(JSON.stringify(shapes[0]));
  const real = process.env.ANNOTATION_E2E_REAL_SAM === "1";
  if (!real) await page.route("**/sam/capabilities", route => route.fulfill({
    json: { box: true, points: true, mask_prompt: true, reasons: [] },
  }));
  const prompts: unknown[] = [];
  let candidate: { x: number; y: number; width: number; height: number; png_base64: string } | undefined;
  await page.route("**/sam/proposals", async route => {
    const prompt = route.request().postDataJSON();
    prompts.push(prompt);
    if (prompt.points.length) {
      await route.fulfill({ status: 422, json: { error: "POINT_CONSTRAINT_VIOLATION" } });
    } else if (real) {
      const response = await route.fetch({ timeout: 95_000 });
      candidate = (await response.json()).mask_patch;
      await route.fulfill({ response });
    } else {
      candidate = { x: 42, y: 65, width: 89, height: 89, png_base64: synthetic };
      await route.fulfill({ json: { ...prompt, proposal_id: "offline-" + prompts.length, provider: "offline",
        mask_patch: candidate } });
    }
  });
  await openFirstItem(page);
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await button("選取第 2 個框選").click();
  await button("SAM 遮罩").click();
  const panel = page.locator(".inline-sam-panel");
  await expect(panel).toContainText("取代第 2 個物件");
  await expect(button("框提示")).toBeEnabled({ timeout: 30_000 });
  await button("框提示").click();
  const layer = page.locator(".sam-prompt-layer");
  const preview = layer.locator("image");
  await expect(preview).toBeVisible({ timeout: real ? 95_000 : 5_000 });
  expect(prompts[0]).toMatchObject({ roi_xyxy: [36,60,135,160], points: [] });
  const previous = await preview.getAttribute("href");
  await button("背景點").click();
  const bounds = (await layer.boundingBox())!;
  await page.mouse.click(bounds.x + bounds.width * 0.63, bounds.y + bounds.height * 0.44);
  await expect(panel.getByRole("alert")).toContainText("移除最近一點");
  await expect(layer.locator("circle[data-invalid]")).toHaveCount(1);
  expect(await preview.getAttribute("href")).toBe(previous);
  await expect(button("接受遮罩 ↵")).toBeDisabled();
  expect(await readFile(sidecar, "utf8")).toBe(original);
  await button("移除最近一點").click();
  await expect(button("接受遮罩 ↵")).toBeEnabled({ timeout: real ? 95_000 : 5_000 });
  expect(prompts).toHaveLength(3);
  expect(await readFile(sidecar, "utf8")).toBe(original);
  await page.keyboard.press("Enter");
  await expect(panel).toHaveCount(0);
  await button("保存標注").click();
  const read = async () => JSON.parse(await readFile(sidecar, "utf8")).shapes;
  await expect.poll(async () => (await read())[1].shape_type).toBe("mask");
  const saved = await read();
  expect(saved).toEqual([shapes[0], { ...shapes[1], shape_type: "mask", points: expect.any(Array), mask: expect.any(String) }]);
  await stopLocalService();
  serviceProcess = await startLocalService();
  const restored = waitForItemDetail(page);
  await page.reload();
  expect((await (await restored).json()).annotation.shapes).toEqual(saved);
  await expect(page.locator("image.canvas-mask")).toHaveCount(1);
  expect(hash(await readFile(image))).toBe(imageHash);
  expect(hash(JSON.stringify((await read())[0]))).toBe(firstHash);
  expect(candidate).toBeDefined();
  execFileSync(python, ["-c", `
import io, sys, json, base64
from PIL import Image
def raster(data,x,y,w,h):
    patch = Image.open(io.BytesIO(base64.b64decode(data,validate=True)))
    assert patch.size == (w,h) and patch.mode == "L" and patch.getbbox()
    result = Image.new("L",(320,240))
    result.paste(patch,(x,y))
    return result.tobytes()
s = json.load(open(sys.argv[1]))["shapes"][1]
(x,y),(r,b) = s["points"]
p = json.load(sys.stdin)
assert raster(s["mask"],x,y,r-x+1,b-y+1) == raster(p["png_base64"],p["x"],p["y"],p["width"],p["height"])
`, sidecar], { input: JSON.stringify(candidate) });
});

async function openExtensionStudio(page:Page, exif=false) {
  temporaryRoot = await mkdtemp(join(tmpdir(),"annotation-extension-e2e-"));
  temporaryRoots.push(temporaryRoot);
  appDataDir=join(temporaryRoot,"app data");
  sourceDir=join(temporaryRoot,"test samples");
  await mkdir(sourceDir);
  execFileSync(process.env.ANNOTATION_PYTHON || "python3",["-c",
    "from PIL import Image; import sys; Image.new('RGB',(32,24),(10,30,80)).save(sys.argv[1])",join(sourceDir,"a.png")]);
  if(exif) execFileSync(process.env.ANNOTATION_PYTHON || "python3",["-c",
    "from PIL import Image; import sys; meta=Image.Exif(); meta[274]=6; Image.new('RGB',(40,28),(20,20,20)).save(sys.argv[1],exif=meta)",join(sourceDir,"b.jpg")]);
  await writeFile(join(sourceDir,"a.json"),JSON.stringify({imagePath:"a.png",imageWidth:32,imageHeight:24,
    shapes:[{shape_type:"rectangle",label:"scratch",points:[[1,2],[4,5]]}]}));
  servicePort=await freeLoopbackPort();
  serviceProcess=await startLocalService();
  await page.goto(`http://127.0.0.1:${servicePort}`);
  await page.getByRole("navigation",{name:"工作流程"}).getByRole("button",{name:"資料集"}).click();
  await page.getByLabel("資料夾路徑").fill(sourceDir);
  await page.getByRole("button",{name:/開啟資料夾並開始標注/}).click();
  await page.getByRole("tab",{name:"設定"}).click();
  await page.getByText("Python 擴充",{exact:true}).click();
}

async function addExtensionSample(page:Page,kind:string) {
  const panel=page.locator(".extension-panel");
  const name=kind+"_v1.py";
  const download=page.waitForEvent("download");
  await panel.getByRole("link",{name}).click({timeout:3000});
  const file=await download;
  expect(file.suggestedFilename()).toBe(name);
  const path=join(temporaryRoot,name);
  await file.saveAs(path);
  await panel.getByLabel("加入 Python 單檔").setInputFiles(path);
  const row=panel.locator("section").first();
  await expect(row.getByRole("button",{name:"試跑目前影像"})).toBeDisabled();
  await row.getByLabel(/我信任這個外掛/).check();
  await row.getByRole("button",{name:"允許執行"}).click();
  return row;
}

test("extension v1 runs three downloaded offline functions without changing pixels or annotations",async({page})=>{
  await openExtensionStudio(page);
  const hashes=async()=>Promise.all(["a.png","a.json"].map(async name=>
    createHash("sha256").update(await readFile(join(sourceDir,name))).digest("hex")));
  const before=await hashes();
  for(const kind of ["enhance","predict","inspect"]){
    const row=await addExtensionSample(page,kind);
    await row.getByRole("button",{name:"試跑目前影像"}).click();
    await expect(row.getByText(/試跑成功/)).toBeVisible();
    if(kind==="enhance"){
      const image=row.getByAltText("外掛強化結果");
      await expect(image).toBeVisible();
      expect(await image.evaluate(async(e:HTMLImageElement)=>{
        await e.decode();
        const canvas=document.createElement("canvas");
        const ctx=canvas.getContext("2d")!;
        ctx.drawImage(e,0,0);
        return [e.naturalWidth,e.naturalHeight,...ctx.getImageData(0,0,1,1).data.slice(0,3)];
      })).toEqual([32,24,20,40,90]);
    }else if(kind==="predict") await expect(row.getByText(/scratch · 0.55/)).toBeVisible();
    else await expect(row.getByText(/圖形 1 · 框太小/)).toBeVisible();
    expect(await hashes()).toEqual(before);
  }
  await page.reload();
  await page.getByRole("tab",{name:"設定"}).click();
  await page.getByText("Python 擴充",{exact:true}).click();
  await expect(page.getByRole("button",{name:"試跑目前影像"})).toHaveCount(3);
  for(const button of await page.getByRole("button",{name:"試跑目前影像"}).all()) await expect(button).toBeDisabled();
  expect(await hashes()).toEqual(before);
});

test("enhancement recipe separates display from model input across EXIF, comparison and restart",async({page})=>{
  test.setTimeout(60_000);
  await page.setViewportSize({width:1550,height:1020});
  page.setDefaultTimeout(5000);
  await openExtensionStudio(page,true);
  await page.locator(".item-row").filter({hasText:"a.png"}).click();
  const hashes=()=>Promise.all(["a.png","b.jpg","a.json"].map(async name=>
    createHash("sha256").update(await readFile(join(sourceDir,name))).digest("hex")));
  const before=await hashes();
  const script=join(temporaryRoot,"pixels.py");
  const record=join(temporaryRoot,"log.txt");
  await writeFile(script,`import sys,json
from PIL import Image
with Image.open(sys.argv[-1]) as im:
    with open(${JSON.stringify(record)},'a') as f: print(*im.size,im.getpixel((0,0))[0],file=f)
print(json.dumps(dict(predictions=[dict(label="scratch",points=[[5,6],[9,11]],score=.9)])))`);
  await addExtensionSample(page,"enhance");
  const editor=page.locator(".recipe-editor");
  await page.locator(".recipe-panel > summary").filter({hasText:"影像強化"}).click({timeout:2000});
  await editor.getByLabel("配方名稱").fill("亮度測試");
  await editor.getByLabel("新增步驟").selectOption("python:example.bright");
  const save=page.waitForResponse(r=>r.url().endsWith("/enhancements")&&r.request().method()==="POST");
  await editor.getByText("保存配方").click();
  const saved=await (await save).json();
  expect(saved.recipe.steps[0].params.offset).toEqual(10);
  expect(JSON.stringify(saved)).not.toContain("permit");
  await page.getByText("輔助",{exact:true}).click();
  await page.getByRole("button",{name:"左右比較"}).click();
  await expect(page.locator(".comparison-original img")).toBeVisible();
  const preview=page.waitForResponse(r=>r.url().includes("/enhancements/preview")&&r.ok()&&r.request().postDataJSON().recipe.name==="亮度測試");
  await page.getByRole("button",{name:/b\.jpg/}).first().click();
  expect((await (await preview).json()).recipe_digest).toBe(saved.recipe_digest);
  await expect(page.getByText("處理強化預覽中…")).toHaveCount(0);
  await expect(page.getByText("重試強化")).toHaveCount(0);
  await page.getByRole("tab",{name:"AI 預標注"}).click();
  const panel=page.getByRole("region",{name:"AI 預標注"});
  await panel.getByLabel("模型來源").selectOption("python");
  await panel.getByLabel("Python 腳本路徑").fill(script);
  await panel.getByLabel("我信任這個本機腳本並允許執行").check();
  await panel.locator("summary").filter({hasText:"推論選項"}).click();
  await panel.getByLabel("處理既有物件標注").selectOption("append");
  const run=async()=>{
    const next=page.waitForResponse(r=>r.url().endsWith("prelabel/preview"));
    await panel.getByText("試跑並預覽此圖").click();
    const data=await (await next).json();
    expect(data.items[0].status).toBe("ready");
    await panel.getByText("調整推論設定").click();
    return data.recipe_digest;
  };
  await expect(panel.getByLabel("推論輸入")).toHaveValue("");
  expect(await run()).toBeNull();
  await panel.getByLabel("推論輸入").selectOption(saved.recipe_id);
  expect(await run()).toBe(saved.recipe_digest);
  await page.getByRole("tab",{name:"設定"}).click();
  await editor.getByLabel("offset").fill("20");
  await page.getByRole("tab",{name:"AI 預標注"}).click();
  expect(await run()).toBe(saved.recipe_digest);
  expect((await readFile(record,"utf8")).trim().split("\n")).toEqual(["28 40 20","28 40 30","28 40 30"]);
  await stopLocalService();
  servicePort=await freeLoopbackPort();
  serviceProcess=await startLocalService();
  await page.goto(`http://127.0.0.1:${servicePort}`);
  await page.getByRole("navigation",{name:"工作流程"}).getByRole("button",{name:"資料集"}).click();
  await page.getByLabel("資料夾路徑").fill(sourceDir);
  await page.getByRole("button",{name:/開啟資料夾並開始標注/}).click();
  await page.getByRole("tab",{name:"設定"}).click();
  await page.locator(".recipe-panel > summary").filter({hasText:"影像強化"}).click();
  await expect(editor.getByLabel("已存配方")).toHaveValue(saved.recipe_id);
  await expect(editor.getByText(/重新授權/)).toBeVisible();
  await page.getByRole("tab",{name:"AI 預標注"}).click();
  await expect(panel.getByLabel("推論輸入")).toHaveValue("");
  expect(await hashes()).toEqual(before);
  await expect(readFile(join(sourceDir,"b.json"))).rejects.toThrow(/ENOENT/);
});

test("candidate review retains both proposals, applies only the second and never writes in auto mode",async({page})=>{
  page.setDefaultTimeout(6000);
  await openExtensionStudio(page);
  const path=join(sourceDir,"a.json");
  const before=await readFile(path,"utf8");
  const original=await readFile(join(sourceDir,"a.png"));
  const script=join(temporaryRoot,"offline.py");
  await writeFile(script,`import json
print(json.dumps(dict(candidate_floor=.25,all_classes=True,postprocess_matches=True,coverage="complete",
    predictions=[dict(label="defect",score=.59999,points=[[5,6],[9,10]]),
                 dict(label="defect",score=.95,points=[[12,8],[20,19]])])))`);
  const workflow=page.getByRole("navigation",{name:"工作流程"});
  await workflow.getByRole("button",{name:"資料集"}).click();
  await page.getByRole("button",{name:"標籤管理"}).click();
  await page.getByLabel("框選標籤").fill("scratch");
  await page.getByRole("button",{name:/保存工作區設定/}).click();
  await expect(page.getByText("工作區設定已保存")).toBeVisible();
  await workflow.getByRole("button",{name:"標注工作台"}).click();
  await page.getByRole("tab",{name:"AI 預標注"}).click();
  const panel=page.getByRole("region",{name:"AI 預標注"});
  await panel.getByLabel("模型來源").selectOption("python");
  await panel.getByLabel("Python 腳本路徑").fill(script);
  await panel.getByLabel("我信任這個本機腳本並允許執行").check();
  await panel.locator("summary").filter({hasText:"推論選項"}).click();
  await panel.getByLabel("處理既有物件標注").selectOption("append");
  let writes=0;
  page.on("request",req=>{if(req.url().endsWith("/prelabel/apply")) writes++;});
  await panel.getByLabel("自動預覽並預取後 5 張").check();
  await expect(panel.getByText(/唯讀預覽 · 2/)).toBeVisible();
  await expect(page.locator(".canvas-suggestions-layer rect")).toHaveCount(2);
  await panel.getByText("取消預取").click();
  expect(writes).toBe(0);
  expect(await readFile(path,"utf8")).toBe(before);
  const call=page.waitForResponse(r=>r.url().endsWith("/prelabel/preview"));
  await panel.getByText("試跑並預覽此圖").click();
  const result=await (await call).json();
  await panel.getByLabel(/defect → 專案標籤/).selectOption("label:scratch");
  await panel.getByLabel("採納候選物件 2 defect").check();
  await expect(panel.getByLabel("採納候選物件 1 defect")).not.toBeChecked();
  expect(await readFile(path,"utf8")).toBe(before);
  await panel.getByRole("button",{name:"套用到 1 張影像"}).click();
  await expect(panel.getByText(/已套用 1 張/)).toBeVisible();
  const stored=JSON.parse(await readFile(path,"utf8"));
  expect(stored.shapes).toHaveLength(2);
  expect(stored.shapes[0]).toEqual(JSON.parse(before).shapes[0]);
  expect(stored.shapes[1]).toMatchObject({label:"scratch",points:[[12,8],[20,19]],score:.95,
    annotation_source:{candidate_id:result.items[0].predictions[1].candidate_id,predicted_label:"defect",run_id:result.run_id}});
  expect(writes).toBe(1);
  await stopLocalService();
  serviceProcess=await startLocalService();
  await page.reload();
  await page.getByRole("tab",{name:"AI 預標注"}).click();
  await expect(panel.getByLabel("自動預覽並預取後 5 張")).not.toBeChecked();
  await panel.getByText("候選紀錄",{exact:true}).click();
  await panel.getByLabel("推論批次").selectOption(result.run_id);
  await expect(panel.getByText(/2 筆候選/)).toBeVisible();
  await expect(panel.getByText(/defect · /)).toHaveCount(2);
  expect(await readFile(join(sourceDir,"a.png"))).toEqual(original);
  expect(JSON.parse(await readFile(path,"utf8"))).toEqual(stored);
  await expect(readFile(join(sourceDir,"a.png.review.json"))).rejects.toThrow(/ENOENT/);
});

test("QC-03B checks 100 of 101, locates, dismisses, restores and flags only on request",async({page})=>{
  page.setDefaultTimeout(6000);
  await stopLocalService();
  temporaryRoot=await mkdtemp(join(tmpdir(),"annotation-quality-"));
  temporaryRoots.push(temporaryRoot);
  sourceDir=join(temporaryRoot,"images");
  appDataDir=join(temporaryRoot,"data");
  await mkdir(sourceDir);
  for(let i=0;i<101;i++) await writeFile(join(sourceDir,String(i).padStart(3,"0")+".png"),PNG_FIXTURE);
  await writeFile(join(sourceDir,"001.json"),JSON.stringify({shapes:[
    {label:"scratch",shape_type:"rectangle",points:[[1,2],[10,12]]},
    {label:"scratch",shape_type:"rectangle",points:[[21,12],[23,18]]}]}));
  const snapshot=async()=>Promise.all((await readdir(sourceDir)).sort().map(async name=>
    [name,createHash("sha256").update(await readFile(join(sourceDir,name))).digest("hex")]));
  const before=await snapshot();
  const batches:number[]=[];
  const flags:string[]=[];
  page.on("request",req=>{
    if(req.url().endsWith("/quality/check")) batches.push(req.postDataJSON().item_ids.length);
    if(req.method()==="PUT" && req.url().endsWith("/review")) flags.push(req.postDataJSON().action);
  });
  await openFirstItem(page);
  await page.getByRole("tab",{name:"設定"}).click();
  await page.locator("summary").filter({hasText:"品質檢查"}).click();
  const qc=page.getByRole("region",{name:"品質檢查"});
  await qc.getByText("檢查清單 101 張").click();
  await expect(qc.getByText(/已檢查 100 \/ 101/)).toBeVisible();
  await qc.getByText("取消檢查").click();
  await expect(qc.getByText(/未完成 1$/)).toBeVisible();
  await qc.getByText("定位物件 2").click();
  await expect(page.locator(".image-header")).toContainText("001.png");
  await expect(page.locator(".canvas-outline-layer .canvas-box[data-selected=true]")).toHaveAttribute("x","21");
  await qc.getByText("忽略提示").click();
  await qc.getByText("還原提示").click();
  await expect(qc.getByText("忽略提示")).toBeVisible();
  expect(await snapshot()).toEqual(before);
  expect(flags).toEqual([]);
  await qc.getByText("轉待確認").click();
  await expect.poll(()=>flags).toEqual(["flag"]);
  await expect.poll(()=>readdir(sourceDir)).toContain("001.png.review.json");
  expect((await snapshot()).filter(([name])=>name!=="001.png.review.json")).toEqual(before);
  expect(batches).toEqual([100]);
  expect(flags).toEqual(["flag"]);
});

test("QUE-01A QUE-04A compares saved scores with full-run rules and navigates ranked pages",async({page})=>{
  test.setTimeout(60000);
  await stopLocalService();
  temporaryRoot=await mkdtemp(join(tmpdir(),"annotation-queues-"));
  temporaryRoots.push(temporaryRoot);
  appDataDir=join(temporaryRoot,"data");
  sourceDir=join(temporaryRoot,"scores");
  await mkdir(sourceDir);
  const table:Record<string,Array<number|null>>={A:[.4],B:[.6],C:[.5,.95],D:[.2,.55],E:[.39],F:[],G:[.5,null],H:[.55]};
  for(const [key,scores] of Object.entries(table)){
    await writeFile(join(sourceDir,key+".png"),PNG_FIXTURE);
    await writeFile(join(sourceDir,key+".json"),JSON.stringify({shapes:scores.map((score,n)=>({
      label:n?"other":"defect",shape_type:"rectangle",points:[[2+n*16,3],[14+n*16,20]],...(score===null?{}:{score})}))}));
  }
  const {url}=await openFirstItem(page);
  const mid=new URL(url).pathname.split("/")[3];
  const dataset=page.getByLabel("目前資料集");
  await expect(dataset).toHaveValue(mid);
  // Offline evidence only. D contains a score below the declared floor and G a null.
  // Seed the isolated history directly so production candidate validation stays strict.
  execFileSync(process.env.ANNOTATION_PYTHON??"python3",["-c",`
from pathlib import Path
from annotation_web.service import AnnotationService
import sys,json
svc=AnnotationService(Path(sys.argv[1]))
mid=sys.argv[2]
table=json.loads(sys.argv[3])
with svc.prediction_runs.connection() as db:
    for item in svc.workspace(mid)["items"]:
        iid=item["item_id"]
        key=item["name"][0]
        cs=[dict(candidate_id="c"+str(n),score=s,label="other" if n else "defect",shape_type="rectangle",
                 points=[[2+16*n,3],[14+16*n,20]]) for n,s in enumerate(table[key])]
        row=dict(manifest_id=mid,item_id=iid,run_id="offline",model_id="detector",provider="python",
                 model_digest="a"*64,options_digest="b"*64,candidate_floor=.5 if key=="H" else .25,
                 task="detection",coverage="complete",status="ready" if cs else "empty",recipe_digest=None,iou=None,
                 label_map={"defect":"defect","other":None},image_revision=svc.item_detail(mid,iid)["image_revision"],
                 created_at="2026-01-01T00:00:00Z",candidates=cs)
        db.execute("INSERT INTO runs VALUES (?,?,?,?,?,?)",(mid,"offline",iid,"detector",row["created_at"],json.dumps(row)))
`,appDataDir,mid,JSON.stringify(table)],{cwd:REPO_ROOT});
  const rows=page.locator(".item-list .item-row");
  async function check(keys:string){
    await expect(rows).toHaveCount(keys.length);
    for(const [i,k] of [...keys].entries()) await expect(rows.nth(i)).toContainText(k+".png");
  }
  const snapshot=async()=>{
    const pref=join(appDataDir,"confidence-preferences-v1");
    const files=[...(await readdir(sourceDir)).map(n=>join(sourceDir,n)),
      ...(await readdir(pref)).map(n=>join(pref,n)),join(appDataDir,"prediction-runs-v1.sqlite3")];
    return Promise.all(files.sort().map(async f=>[basename(f),createHash("sha256").update(await readFile(f)).digest("hex")]));
  };
  await page.locator(".filter-toggle").click();
  const saved=page.waitForResponse(r=>r.url().includes("/confidence-preferences")&&r.request().method()==="POST");
  await page.getByRole("combobox",{name:"物件模型分數",exact:true}).selectOption("range");
  expect((await saved).ok()).toBeTruthy();
  await check("ABCDGH");
  const before=await snapshot();
  await page.locator(".filter-toggle").click();
  const toggle=page.getByRole("button",{name:"樣本佇列",exact:true});
  const submit=page.getByRole("button",{name:"套用佇列"});
  await toggle.click();
  await page.getByLabel("推論批次",{exact:true}).selectOption("offline");
  await submit.click();
  await check("BDA");
  await expect(page.getByText("無法判定 2 張")).toBeVisible();
  await page.getByLabel("警報條件").selectOption("gte");
  await submit.click();
  await check("DA");
  await page.getByText("退出佇列").click();
  await check("ABCDGH");
  expect(await snapshot()).toEqual(before);
  const second=join(temporaryRoot,"neighbours");
  await mkdir(second);
  for(let i=0;i<22;i++) await writeFile(join(second,String(i).padStart(2,"0")+".png"),PNG_FIXTURE);
  await page.getByRole("navigation",{name:"工作流程"}).getByRole("button",{name:"資料集",exact:true}).click();
  await page.getByLabel("資料夾路徑").fill(second);
  await page.getByRole("button",{name:/開啟資料夾並開始標注/}).click();
  await expect(page.locator(".image-header")).toContainText("00.png");
  await toggle.click();
  await page.getByLabel("佇列類型").selectOption("unlabeled");
  await submit.click();
  await expect(page.getByText(/全集命中 22 張/)).toBeVisible();
  await toggle.click();
  await rows.nth(19).click();
  await expect(page.locator(".image-header")).toContainText("19.png");
  await page.keyboard.press("n");
  await expect(page.locator(".image-header")).toContainText("20.png");
  await expect(page.locator(".item-row[aria-current=true]")).toContainText("20.png");
  await expect(page.locator(".pagination")).toContainText("2 / 2");
  await expect(rows).toHaveCount(2);
  await dataset.selectOption(mid);
  await check("ABCDGH");
  await expect(page.getByText("退出佇列")).toHaveCount(0);
  expect(await snapshot()).toEqual(before);
});

test("Workbench lab: quick keys, scan tiles, snapshot, batch mask review and restore",async({page})=>{
  test.setTimeout(135000);
  await stopLocalService();
  temporaryRoot=await mkdtemp(join(tmpdir(),"annotation-lab-"));
  temporaryRoots.push(temporaryRoot);
  appDataDir=join(temporaryRoot,"state");
  sourceDir=join(temporaryRoot,"images");
  await mkdir(sourceDir);
  const png=execFileSync(process.env.ANNOTATION_PYTHON??"python3",["-c",`
from PIL import Image,ImageDraw
import sys,io,base64
img=Image.new("RGB",(1920,1080),"#163047")
ImageDraw.Draw(img).ellipse((440,300,739,599),fill="#fdb243")
img.save(sys.argv[1]+"/a.png")
img.save(sys.argv[1]+"/b.png")
m=Image.new("L",(300,300))
ImageDraw.Draw(m).ellipse((0,0,299,299),fill=255)
f=io.BytesIO()
m.save(f,format="PNG")
print(base64.b64encode(f.getvalue()).decode())
`,sourceDir],{encoding:"utf8"}).trim();
  const file=join(sourceDir,"a.json");
  const initial=JSON.stringify({imageWidth:1920,imageHeight:1080,imagePath:"a.png",imageData:null,flags:{},
    shapes:[{label:"spot",shape_type:"rectangle",points:[[430,290],[750,610]],flags:{}}]});
  await writeFile(file,initial);
  const real=process.env.ANNOTATION_E2E_REAL_SAM==="1";
  if(!real)await page.route("**/sam/proposals",route=>route.fulfill({json:{...route.request().postDataJSON(),proposal_id:"lab-1",provider:"offline",mask_patch:{x:440,y:300,width:300,height:300,png_base64:png}}}));
  await openFirstItem(page);
  const button=(name:string)=>page.getByRole("button",{name,exact:true});
  const canvas=page.getByLabel("圖片與標注框",{exact:true});
  await button("快標").click();
  await canvas.press("q");
  await expect(page.getByLabel("原始影像",{exact:true})).toBeVisible();
  await page.keyboard.press("q");
  await canvas.press("ArrowDown");
  await expect(page.locator(".image-header")).toContainText("b.png");
  await canvas.press("ArrowUp");
  await expect(page.locator(".image-header")).toContainText("a.png");
  await button("逐區").click();
  await button("下一區").click();
  await button("逐區").click();
  if(process.env.ANNOTATION_LAB_SHOTS)await page.screenshot({path:join(process.env.ANNOTATION_LAB_SHOTS,"canvas.png")});
  await button("工具箱").click();
  const modal=page.getByRole("dialog",{name:"標註工具箱"});
  await modal.getByRole("button",{name:"版本與健檢"}).click();
  await modal.getByLabel("版本名稱").fill("before");
  await button("建立快照").click();
  await expect(modal.getByText(/已建立快照/)).toBeVisible();
  await button("批次 SAM").click();
  await button("預覽前 2 張").click();
  await expect(modal.getByText(/預覽結束/)).toBeVisible({timeout:95000});
  await expect(modal.locator("article").first()).toContainText("spot");
  await expect(modal.locator("article input").first()).toBeEnabled();
  expect(await readFile(file,"utf8")).toBe(initial);
  await modal.locator("article input").first().check();
  if(process.env.ANNOTATION_LAB_SHOTS)await page.screenshot({path:join(process.env.ANNOTATION_LAB_SHOTS,"lab.png")});
  await button("採用 1 張…").click();
  await button("確認儲存").click();
  await expect(modal.getByText(/已儲存 1 張/)).toBeVisible();
  expect(JSON.parse(await readFile(file,"utf8")).shapes[0].shape_type).toBe("mask");
  await button("版本與健檢").click();
  await expect(modal.getByLabel("原版本").locator("option")).toHaveCount(2);
  await modal.getByLabel("原版本").selectOption({index:1});
  await button("比對版本").click();
  await button("對照").click();
  await expect(modal.locator(".lab-pair svg")).toHaveCount(2);
  await button("還原…").click();
  await button("確認還原 1 張").click();
  await expect(modal.getByText(/已還原 1 張/)).toBeVisible();
  expect(JSON.parse(await readFile(file,"utf8")).shapes[0].shape_type).toBe("rectangle");
  await button("關閉標註工具箱").click();
});

test("Workbench lab: custom Python batch, saved recipe, comparison and near-alarm review",async({page})=>{
  await stopLocalService();
  await openExtensionStudio(page,true);
  const file=join(sourceDir,"a.json"),before=await readFile(file,"utf8");
  const script=join(temporaryRoot,"detector.py");
  await writeFile(script,`import json, sys
score=.8 if sys.argv[sys.argv.index("--image")+1].endswith("a.png") else .56
print(json.dumps(dict(candidate_floor=.25,all_classes=True,postprocess_matches=True,coverage="complete",
    predictions=[dict(label="scratch",score=score,points=[[5,6],[9,10]])])))`);
  await page.getByRole("tab",{name:"AI 預標注"}).click();
  const panel=page.getByRole("region",{name:"AI 預標注"});
  await panel.getByLabel("模型來源").selectOption("python");
  await panel.getByLabel("Python 腳本路徑").fill(script);
  await panel.getByLabel("我信任這個本機腳本並允許執行").check();
  const button=(name:string)=>page.getByRole("button",{name,exact:true});
  await button("工具箱").click();
  const lab=page.getByRole("dialog",{name:"標註工具箱"});
  await lab.getByLabel("使用 AI 預框").check();
  await lab.getByLabel("SAM 精修").uncheck();
  await lab.getByLabel("流程名稱").fill("inspect");
  await button("儲存流程").click();
  await expect(lab.getByText(/流程已儲存/)).toBeVisible();
  await button("預覽前 2 張").click();
  await expect(lab.getByText(/預覽結束/)).toBeVisible({timeout:20000});
  await expect(lab.locator("article input:enabled")).toHaveCount(2);
  await button("模型對照").click();
  await expect(lab.getByLabel("模型 A")).toContainText("2 張");
  await button("比對目前影像").click();
  await expect(lab.locator(".lab-pair svg")).toHaveCount(2);
  await expect(lab.locator(".lab-pair")).toContainText("80.0%");
  await button("漏報挖掘").click();
  await button("產生覆核清單").click();
  await expect(lab.getByText(/1 張待覆核/)).toBeVisible();
  await button("開始逐張覆核 →").click();
  await expect(page.locator(".image-header")).toContainText("b.jpg");
  expect(await readFile(file,"utf8")).toBe(before);
  await expect(readFile(join(sourceDir,"b.json"))).rejects.toThrow(/ENOENT/);
  await button("工具箱").click();
  await lab.getByLabel("載入流程").selectOption({label:"inspect"});
  await expect(lab.getByLabel("使用 AI 預框")).toBeChecked();
  await expect(lab.getByLabel("SAM 精修")).not.toBeChecked();
  await button("關閉標註工具箱").click();
});

test("Workbench lab: quick review focuses the next image, preserves inputs and only accepts explicit proposals",async({page})=>{
  await stopLocalService();
  await openExtensionStudio(page,true);
  const script=join(temporaryRoot,"quick.py");
  await writeFile(script,`import json
print(json.dumps(dict(predictions=[dict(label="scratch",score=.93,points=[[6,7],[14,17]])])))`);
  await page.getByRole("tab",{name:"AI 預標注"}).click();
  const panel=page.getByRole("region",{name:"AI 預標注"});
  await panel.getByLabel("模型來源").selectOption("python");
  await panel.getByLabel("Python 腳本路徑").fill(script);
  await panel.getByLabel("我信任這個本機腳本並允許執行").check();
  await page.getByRole("button",{name:"快標",exact:true}).click();
  const canvas=page.getByLabel("圖片與標注框",{exact:true});
  await canvas.press("f");
  await expect(page.locator(".image-header")).toContainText("b.jpg");
  await expect(canvas).toBeFocused();
  const accept=page.getByRole("button",{name:/Space 採用 1 個/});
  await expect(accept).toBeVisible({timeout:12000});
  const input=page.getByPlaceholder("搜尋檔名或資料夾…");
  await input.fill("b.jpg");
  await input.press("ArrowUp");
  await expect(page.locator(".image-header")).toContainText("b.jpg");
  await expect(readFile(join(sourceDir,"b.json"))).rejects.toThrow(/ENOENT/);
  await expect(accept).toBeVisible();
  await canvas.press("Space");
  await canvas.press("Enter");
  await expect.poll(async()=>readFile(join(sourceDir,"b.json"),"utf8").catch(()=>"")).toContain("scratch");
  const shapes=JSON.parse(await readFile(join(sourceDir,"b.json"),"utf8")).shapes;
  expect(shapes).toHaveLength(1);
});

test("F12 verifies model pixels, inverse boxes, legacy replay and explicit upgrade", async ({ page }) => {
  test.setTimeout(90000);
  await stopLocalService();
  await page.setViewportSize({width: 1550, height: 1020});
  await openExtensionStudio(page);
  const hashes = () => Promise.all(["a.png", "a.json"].map(async filename =>
    createHash("sha256").update(await readFile(join(sourceDir, filename))).digest("hex")));
  const before = await hashes();
  const editor = page.locator(".recipe-editor");
  const openPanel = () => page.locator(".recipe-panel > summary").filter({hasText:"影像強化"}).click();
  const add = (op: string) => editor.getByLabel("新增步驟").selectOption(op);
  const field = (name: string, value: number) => editor.getByLabel(name, {exact:true}).fill(String(value));
  const save = async () => {
    const pending = page.waitForResponse(r => r.url().endsWith("/enhancements") && r.request().method()==="POST");
    await editor.getByRole("button", {name:"保存配方"}).click();
    const response = await pending;
    expect(response.ok()).toBeTruthy();
    return {url:response.url(), row:await response.json()};
  };
  const inspect = async () => {
    const pending = page.waitForResponse(r => r.url().endsWith("/enhancements/preview") &&
      r.request().postDataJSON().view === "output");
    await editor.getByRole("button", {name:"核對配方輸出"}).click();
    const meta = await (await pending).json();
    const image = editor.getByAltText("配方輸出預覽");
    await expect(image).toBeVisible();
    const samples = await image.evaluate(async (el: HTMLImageElement) => {
      await el.decode();
      const c = document.createElement("canvas");
      c.width = el.naturalWidth;
      c.height = el.naturalHeight;
      const ctx = c.getContext("2d")!;
      ctx.drawImage(el, 0, 0);
      return [c.width, c.height, ...[0, 6].map(i => ctx.getImageData(i,i,1,1).data[0])];
    });
    return {meta, samples};
  };
  await openPanel();
  await editor.getByLabel("配方名稱").fill("F12 Sample");
  await add("gamma_inverse");
  await editor.getByLabel("Gamma（1/g）參數").press("End");
  for (let i=0; i<10; i++) await editor.getByLabel("Gamma（1/g）參數").press("ArrowLeft");
  await add("crop");
  await field("裁切寬", 12);
  await field("裁切高", 10);
  await field("裁切左", 3);
  await field("裁切上", 2);
  await add("resize");
  await field("縮放寬", 24);
  await field("縮放高", 20);
  await add("pad");
  await field("補邊左", 4);
  await field("補邊上", 2);
  const {row, url} = await save();
  expect(row.recipe.schema).toBe(2);
  const {meta, samples} = await inspect();
  expect(samples).toEqual([28,22,0,50]);
  expect(meta.recipe_digest).toBe(row.recipe_digest);
  expect(meta.trace.affine).toEqual([2,0,-2,0,2,-2]);
  const script = join(temporaryRoot,"f12.py");
  await writeFile(script,`import sys, json
from PIL import Image
with Image.open(sys.argv[-1]) as im:
    assert im.size == (28,22) and im.getpixel((0,0))[0] == 0 and im.getpixel((6,6))[0] == 50
print(json.dumps(dict(predictions=[dict(label="scratch",points=[[6,6],[12,14]],score=.9)])))`);
  await page.getByRole("tab",{name:"AI 預標注"}).click();
  const panel = page.getByRole("region",{name:"AI 預標注"});
  await panel.getByLabel("模型來源").selectOption("python");
  await panel.getByLabel("Python 腳本路徑").fill(script);
  await panel.getByLabel("我信任這個本機腳本並允許執行").check();
  await panel.locator("summary").filter({hasText:"推論選項"}).click();
  await panel.getByLabel("處理既有物件標注").selectOption("append");
  await expect(panel.getByLabel("推論輸入")).toHaveValue("");
  await panel.getByLabel("推論輸入").selectOption(row.recipe_id);
  const preview = page.waitForResponse(r=>r.url().endsWith("prelabel/preview"));
  await panel.getByText("試跑並預覽此圖").click();
  const data = await (await preview).json();
  expect(data.recipe_digest).toEqual(row.recipe_digest);
  expect(data.items[0]).toMatchObject({status:"ready",coverage:"partial",predictions:[{points:[[4,4],[7,8]]}]});
  await panel.getByText("調整推論設定").click();

  // Seed the unmodified schema-1 format from before the upgrade, then relaunch.
  const legacy = await page.evaluate(async endpoint => {
    const {token} = await (await fetch("/api/session")).json();
    return (await fetch(endpoint,{method:"POST",headers:{"Content-Type":"application/json","X-Annotation-Token":token},
      body:JSON.stringify({recipe:{schema:1,name:"Legacy",steps:[{op:"gamma",params:{gamma:2},enabled:true}]}})})).json();
  }, url);
  await stopLocalService();
  servicePort=await freeLoopbackPort();
  serviceProcess=await startLocalService();
  await page.goto(`http://127.0.0.1:${servicePort}`);
  await page.getByRole("navigation",{name:"工作流程"}).getByRole("button",{name:"資料集"}).click();
  await page.getByLabel("資料夾路徑").fill(sourceDir);
  await page.getByRole("button",{name:/開啟資料夾並開始標注/}).click();
  await page.getByRole("tab",{name:"設定"}).click();
  await openPanel();
  await expect(editor.getByLabel("已存配方")).toHaveValue(legacy.recipe_id);
  expect((await inspect()).samples).toEqual([32,24,0,0]);
  await editor.getByRole("button",{name:"建立新版副本"}).click();
  const copy = (await save()).row;
  expect(copy.recipe_id).not.toBe(legacy.recipe_id);
  expect(copy.recipe.steps[0]).toMatchObject({op:"gamma",version:1,params:{gamma:2}});
  expect((await inspect()).samples).toEqual([32,24,0,0]);
  await editor.getByLabel("已存配方").selectOption(row.recipe_id);
  expect((await inspect()).samples).toEqual(samples);
  await editor.getByLabel("已存配方").selectOption(legacy.recipe_id);
  expect((await inspect()).meta.recipe_digest).toBe(legacy.recipe_digest);
  expect(await hashes()).toEqual(before);
});
